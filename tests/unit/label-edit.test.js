/**
 * src/core/label-edit.js: create, rename and delete ONE label by reading the list and its version, changing that
 * entry, and sending the list back with that version; a version conflict (Zalo's 230) reads again and retries once.
 * Also the `zalo_label` create/rename/delete actions over the same helper, and the delete's confirmation guard.
 *
 * Every id here is fake (tests/unit/no-real-ids.test.js).
 */
import { assertSandboxed } from "../helpers/sandbox.js";
import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import { CONFIG_DIR } from "../../src/core/credentials.js";
import { ZaloApiError } from "../../src/zalo/errors.js";
import {
    LABEL_COLORS,
    LABEL_RETRY_FAILED,
    createLabel,
    deleteLabel,
    findLabel,
    labelNameKey,
    labelOrder,
    nextLabelColor,
    renameLabel,
    setLabelConversations,
} from "../../src/core/label-edit.js";
import { registerTools } from "../../src/mcp/mcp-tools.js";

before(() => assertSandboxed(CONFIG_DIR));

const PEER = "1000000000000000002";

/** Two labels, version 7. */
const seed = () => ({
    version: 7,
    labelData: [
        { id: 3, text: "Khách hàng", textKey: "", color: "#0068FF", emoji: "", offset: 0, conversations: [PEER] },
        { id: 8, text: "Work", textKey: "", color: "#FF6905", emoji: "", offset: 1, conversations: [] },
    ],
});

/**
 * A fake api over a label store. `updateLabels` refuses a stale version with 230, as Zalo does; `conflicts` more
 * refusals are forced first (another device changed the list), each of which also bumps the stored version.
 *
 * @param {{conflicts?: number}} [opts]
 */
function fakeApi({ conflicts = 0 } = {}) {
    let store = seed();
    let forced = conflicts;
    const reads = [];
    const writes = [];
    const api = {
        getLabels: async () => {
            reads.push(store.version);
            return structuredClone(store);
        },
        updateLabels: async ({ labelData, version }) => {
            if (forced > 0) {
                forced--;
                store = { ...store, version: store.version + 1 };
                throw new ZaloApiError("The label list changed since it was read (version conflict)", 230);
            }
            if (version !== store.version) throw new ZaloApiError("stale", 230);
            writes.push({ labelData: structuredClone(labelData), version });
            store = { version: store.version + 1, labelData: structuredClone(labelData) };
            return structuredClone(store);
        },
    };
    return { api, reads, writes, store: () => store };
}

describe("label names", () => {
    it("compare ignoring case, spacing and Vietnamese diacritics", () => {
        assert.equal(labelNameKey("  Khách   HÀNG "), "khach hang");
        assert.equal(labelNameKey("Đối tác"), "doi tac");
        assert.notEqual(labelNameKey("Work"), labelNameKey("Works"));
    });

    it("findLabel takes an id (number or digits) or a name", () => {
        const list = seed().labelData;
        assert.equal(findLabel(list, 8).text, "Work");
        assert.equal(findLabel(list, "3").text, "Khách hàng");
        assert.equal(findLabel(list, "khach hang").id, 3);
        assert.equal(findLabel(list, 99), null);
        assert.equal(findLabel(list, "nope"), null);
    });

    it("a new label's color is the first palette color no label uses", () => {
        // #0068FF and #FF6905 are taken by the seed.
        assert.equal(nextLabelColor(seed().labelData), LABEL_COLORS[2]);
        assert.equal(nextLabelColor([]), LABEL_COLORS[0]);
    });
});

describe("a label's look, conversations and place", () => {
    it("changes color and emoji without a new name; the rest stays", async () => {
        const fa = fakeApi();
        const r = await renameLabel(fa.api, 8, undefined, { color: "#4BC377", emoji: "⭐" });
        assert.deepEqual(r.label, { labelId: 8, text: "Work", color: "#4BC377", emoji: "⭐" });
        assert.deepEqual(fa.writes[0].labelData[0], seed().labelData[0]);
        await assert.rejects(renameLabel(fa.api, 8), /needs a name/);
    });

    it("puts a label on and takes it off, also a group id stored bare, and retries after a conflict", async () => {
        const G = "7000000000000000003";
        const fa = fakeApi({ conflicts: 1 });
        const on = await setLabelConversations(fa.api, "work", [`g${G}`, PEER, PEER], true);
        assert.deepEqual(on.label.conversations, [`g${G}`, PEER]);
        fa.store().labelData[1].conversations.push(G);
        const off = await setLabelConversations(fa.api, 8, [`g${G}`], false);
        assert.deepEqual(off.label.conversations, [PEER]);
        await assert.rejects(setLabelConversations(fa.api, "nope", [PEER], true), /Label not found/);
    });

    it("orders the named labels first, then the others as they are", () => {
        assert.deepEqual(labelOrder(seed().labelData, ["Work"]), [
            { id: 8, offset: 0 },
            { id: 3, offset: 1 },
        ]);
        assert.throws(() => labelOrder(seed().labelData, ["nope"]), /Label not found/);
    });
});

describe("createLabel", () => {
    it("adds one label with the next id, sent with the version it read; the others are untouched", async () => {
        const fa = fakeApi();
        const r = await createLabel(fa.api, "Đối tác", { emoji: "🤝" });
        assert.equal(fa.writes.length, 1);
        assert.equal(fa.writes[0].version, 7, "sent with the version read");
        const sent = fa.writes[0].labelData;
        assert.equal(sent.length, 3);
        assert.deepEqual(sent.slice(0, 2), seed().labelData, "the other labels go back as they were");
        // Red if the id were the count + 1 (3, which label 3 already has) instead of the largest id + 1.
        assert.equal(sent[2].id, 9);
        assert.equal(sent[2].text, "Đối tác");
        assert.equal(sent[2].color, LABEL_COLORS[2]);
        assert.deepEqual(sent[2].conversations, []);
        assert.deepEqual(r, {
            label: { labelId: 9, text: "Đối tác", color: LABEL_COLORS[2], emoji: "🤝" },
            version: 8,
        });
    });

    it("takes the color given", async () => {
        const fa = fakeApi();
        const r = await createLabel(fa.api, "Blue", { color: "#123456" });
        assert.equal(fa.writes[0].labelData[2].color, "#123456");
        assert.equal(r.label.color, "#123456");
    });

    it("refuses a name another label has, ignoring case and diacritics, and sends nothing", async () => {
        const fa = fakeApi();
        await assert.rejects(createLabel(fa.api, "KHACH HANG"), /already exists \(id 3\)/);
        await assert.rejects(createLabel(fa.api, "  "), /needs a name/);
        await assert.rejects(createLabel(fa.api, "x".repeat(31)), /at most 30/);
        assert.equal(fa.writes.length, 0);
    });

    it("a version conflict reads the list again and retries once, with the new version", async () => {
        const fa = fakeApi({ conflicts: 1 });
        const r = await createLabel(fa.api, "Later");
        assert.deepEqual(fa.reads, [7, 8], "read again after the conflict");
        assert.equal(fa.writes.length, 1);
        assert.equal(fa.writes[0].version, 8, "the retry sends the version it read again");
        assert.equal(r.version, 9);
    });

    it("a second conflict in a row fails plainly, code 230", async () => {
        const fa = fakeApi({ conflicts: 2 });
        await assert.rejects(createLabel(fa.api, "Later"), (e) => e.code === 230 && e.message === LABEL_RETRY_FAILED);
        assert.equal(fa.reads.length, 2, "one retry, not more");
        assert.equal(fa.writes.length, 0);
    });

    it("an error other than a conflict is not retried", async () => {
        const fa = fakeApi();
        fa.api.updateLabels = async () => {
            throw new ZaloApiError("boom", 500);
        };
        await assert.rejects(createLabel(fa.api, "Later"), /boom/);
        assert.equal(fa.reads.length, 1);
    });
});

describe("renameLabel", () => {
    it("renames the label given by id or name, keeping its id, color and conversations", async () => {
        const fa = fakeApi();
        const r = await renameLabel(fa.api, "khach hang", "Customers");
        const sent = fa.writes[0].labelData;
        assert.deepEqual(sent[0], { ...seed().labelData[0], text: "Customers" });
        assert.deepEqual(sent[1], seed().labelData[1]);
        assert.equal(r.previousText, "Khách hàng");
        assert.deepEqual(r.label, { labelId: 3, text: "Customers", color: "#0068FF", emoji: "" });
        assert.equal(r.version, 8);
        await renameLabel(fa.api, 8, "Job");
        assert.equal(fa.store().labelData[1].text, "Job");
    });

    it("refuses another label's name and an unknown label, sending nothing", async () => {
        const fa = fakeApi();
        await assert.rejects(renameLabel(fa.api, 8, "khách HÀNG"), /already exists/);
        await assert.rejects(
            renameLabel(fa.api, 42, "New"),
            /Label not found .*Available labels: 3:Khách hàng, 8:Work/,
        );
        assert.equal(fa.writes.length, 0);
    });

    it("renaming a label to its own name with other casing is allowed", async () => {
        const fa = fakeApi();
        const r = await renameLabel(fa.api, 8, "WORK");
        assert.equal(r.label.text, "WORK");
    });

    it("retries once on a conflict", async () => {
        const fa = fakeApi({ conflicts: 1 });
        await renameLabel(fa.api, 8, "Job");
        assert.equal(fa.writes[0].version, 8);
        assert.equal(fa.store().labelData[1].text, "Job");
    });
});

describe("deleteLabel", () => {
    it("asks the guard first, naming the label; a held answer stops it with nothing sent", async () => {
        const fa = fakeApi();
        const asked = [];
        const r = await deleteLabel(fa.api, "Khách hàng", {
            guard: (label, conversations) => {
                asked.push([label, conversations]);
                return { refused: true };
            },
        });
        assert.deepEqual(r, { held: { refused: true } });
        assert.deepEqual(asked, [[{ labelId: 3, text: "Khách hàng", color: "#0068FF", emoji: "" }, 1]]);
        assert.equal(fa.writes.length, 0);
    });

    it("goes ahead when the guard lets it, removing only that label", async () => {
        const fa = fakeApi();
        const r = await deleteLabel(fa.api, 3, { guard: () => null });
        assert.deepEqual(fa.writes[0].labelData, [seed().labelData[1]]);
        assert.equal(fa.writes[0].version, 7);
        assert.deepEqual(r, { label: { labelId: 3, text: "Khách hàng", color: "#0068FF", emoji: "" }, version: 8 });
    });

    it("on a conflict retries without asking again", async () => {
        const fa = fakeApi({ conflicts: 1 });
        let asked = 0;
        await deleteLabel(fa.api, 8, { guard: () => void asked++ });
        assert.equal(asked, 1);
        assert.deepEqual(
            fa.store().labelData.map((l) => l.id),
            [3],
        );
    });

    it("an unknown label fails before the guard", async () => {
        const fa = fakeApi();
        let asked = 0;
        await assert.rejects(deleteLabel(fa.api, "nope", { guard: () => void asked++ }), /Label not found/);
        assert.equal(asked, 0);
    });
});

/** `zalo_label` over the fake store. */
function labelTool(fa) {
    const tools = new Map();
    const buffer = { read: () => ({ messages: [], cursor: 0 }), getStats: () => [], getThreadType: () => null };
    const server = { registerTool: (name, _meta, handler) => tools.set(name, handler) };
    registerTools(server, fa.api, buffer, { isWatched: () => true }, { limits: {} }, { ready: true, get: () => null });
    return async (args) => {
        const res = await tools.get("zalo_label")(args);
        const text = res.content[0].text;
        // A refusal is JSON; a plain error is "Error: <message>".
        return { isError: res.isError === true, text, body: text.startsWith("Error:") ? null : JSON.parse(text) };
    };
}

describe("zalo_label create / rename / delete", () => {
    it("create replies with the label and the new version", async () => {
        const fa = fakeApi();
        const r = await labelTool(fa)({ action: "create", labelText: "Đối tác", color: "#123456" });
        assert.equal(r.isError, false, JSON.stringify(r.body));
        assert.deepEqual(r.body.label, { labelId: 9, text: "Đối tác", color: "#123456", emoji: "" });
        assert.equal(r.body.version, 8);
    });

    it("create refuses a duplicate name as an error", async () => {
        const fa = fakeApi();
        const r = await labelTool(fa)({ action: "create", labelText: "work" });
        assert.equal(r.isError, true);
        assert.match(r.text, /already exists \(id 8\)/);
        assert.equal(fa.writes.length, 0);
    });

    it("rename by labelText with newText", async () => {
        const fa = fakeApi();
        const r = await labelTool(fa)({ action: "rename", labelText: "Work", newText: "Job" });
        assert.equal(r.isError, false, JSON.stringify(r.body));
        assert.deepEqual(r.body.label, { labelId: 8, text: "Job", color: "#FF6905", emoji: "" });
        assert.equal(fa.store().labelData[1].text, "Job");
    });

    it("delete is refused unconfirmed, previewed with dryRun, done with confirm", async () => {
        const fa = fakeApi();
        const call = labelTool(fa);
        const refused = await call({ action: "delete", labelId: 8 });
        // Red if the guard were skipped: label 8 would be gone.
        assert.equal(refused.isError, true);
        assert.equal(refused.body.confirmationRequired, true);
        assert.equal(refused.body.action, "zalo_label delete");
        assert.match(refused.body.wouldDo, /delete label 8 \(Work\)/);
        const dry = await call({ action: "delete", labelId: 8, dryRun: true });
        assert.equal(dry.body.dryRun, true);
        assert.equal(fa.writes.length, 0, "nothing is written unconfirmed or in a dry run");
        const done = await call({ action: "delete", labelId: 8, confirm: true });
        assert.equal(done.isError, false, JSON.stringify(done.body));
        assert.equal(done.body.deleted, true);
        assert.equal(done.body.label.labelId, 8);
        assert.deepEqual(
            fa.store().labelData.map((l) => l.id),
            [3],
        );
    });
});
