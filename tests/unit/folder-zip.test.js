/** What the message of a whole folder says: read from the index of its .zip. */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderFields } from "../../src/zalo/folder-zip.js";
import { zipOf } from "./support/zip.js";

const DIR = mkdtempSync(join(tmpdir(), "zalo-folder-"));
after(() => rmSync(DIR, { recursive: true, force: true }));

const file = (name, bytes) => {
    const path = join(DIR, name);
    writeFileSync(path, bytes);
    return path;
};
const facts = async (names, comment) => {
    const { fdata, ...rest } = await folderFields(file("Trip.zip", zipOf(names, comment)));
    return { ...rest, ...JSON.parse(fdata) };
};

describe("a folder sent whole", () => {
    it("says how many files it has and how many are pictures; the folders in it are none", async () => {
        assert.deepEqual(await facts(["a/", "a/plan.pdf", "a/Bản đồ.PNG", "b.txt"]), {
            fType: 2,
            fileCount: 3,
            type: 1,
            cntImg: 1,
            total: 3,
            ver: 2,
        });
    });

    it("is an album when more than four fifths, or more than 50, are pictures", async () => {
        const of = (pictures, others) => [
            ...Array.from({ length: pictures }, (_, i) => `${i}.jpg`),
            ...Array.from({ length: others }, (_, i) => `${i}.txt`),
        ];
        assert.equal((await facts(of(4, 1))).type, 1);
        assert.equal((await facts(of(5, 1))).type, 2);
        assert.equal((await facts(of(50, 100))).type, 1);
        assert.equal((await facts(of(51, 100))).type, 2);
    });

    it("finds the index before a comment", async () => {
        assert.equal((await facts(["a.txt"], "made here")).total, 1);
    });

    it("refuses what is no zip, an empty one and a broken one", async () => {
        const whole = zipOf(["a.txt", "b.txt"]);
        await assert.rejects(folderFields(file("a.pdf", whole)), /not a \.zip/);
        await assert.rejects(folderFields(file("b.zip", Buffer.from("no"))), /not a \.zip/);
        await assert.rejects(folderFields(file("c.zip", whole.subarray(0, whole.length - 30))), /not a \.zip/);
        await assert.rejects(folderFields(file("d.zip", zipOf(["a/"]))), /no file in it/);
    });
});
