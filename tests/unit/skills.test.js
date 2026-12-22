/**
 * skills/ -- the Agent Skills this package ships for the AI clients that use its MCP tools.
 *
 * Each `skills/<name>/SKILL.md` is loaded by Claude Code (`.claude/skills`), Codex and Antigravity
 * (`.agents/skills`), and later served over MCP (SEP-2640). A client only lists a skill whose frontmatter it can
 * parse and whose `name` is its folder's name, reads every skill's description up front, and shares a small context
 * budget among them (Antigravity: 20k tokens for skills and MCP tools together). A skill that names a tool the server
 * no longer has teaches the agent a call that fails. These checks hold every skill to that, and keep the public
 * package free of ids, phone numbers, tokens and internal hosts.
 */
import "../helpers/sandbox.js";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

const ROOT = resolve(import.meta.dirname, "..", "..");
const SKILLS = join(ROOT, "skills");

/** The limits a skill keeps (bytes / characters). */
const LIMITS = {
    skillMd: 10 * 1024, // aim at 8 KB; one file a client loads whole when the skill applies
    skillFolder: 32 * 1024, // SKILL.md plus its references
    allSkills: 96 * 1024,
    description: 1024, // Agent Skills spec maximum
    allDescriptions: 6000, // every description is in every client's context up front
};

const names = readdirSync(SKILLS, { withFileTypes: true });
const skills = names.filter((e) => e.isDirectory()).map((e) => e.name);

/** Every file under a directory, as absolute paths. */
function filesUnder(dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? filesUnder(join(dir, e.name)) : [join(dir, e.name)],
    );
}

/**
 * The frontmatter of a SKILL.md as {key: raw value}, one `key: value` line each (the form every client parses).
 * @param {string} text
 */
function frontmatter(text) {
    const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
    assert.ok(m, "starts with a --- frontmatter block closed by ---");
    const out = {};
    for (const line of m[1].split("\n")) {
        const kv = /^([a-z][a-z-]*): (.+)$/.exec(line);
        assert.ok(kv, `frontmatter line is one "key: value": ${line.slice(0, 60)}`);
        assert.ok(!(kv[1] in out), `frontmatter key ${kv[1]} given twice`);
        out[kv[1]] = kv[2];
    }
    return out;
}

/** A YAML plain scalar that parses as the text it shows: no `: `, no ` #`, no leading indicator. */
function assertPlainScalar(value, what) {
    assert.doesNotMatch(value, /: | #/, `${what}: ": " or " #" would break the YAML`);
    assert.doesNotMatch(value, /^[-?:,[\]{}#&*!|>'"%@`]/, `${what} starts with a YAML indicator`);
    assert.equal(value, value.trim(), `${what} has surrounding blanks`);
}

/** The MCP tool names the server registers (the source of truth, AGENTS.md §2). */
const TOOLS = new Set(
    [
        ...readFileSync(join(ROOT, "src", "mcp", "mcp-tools.js"), "utf8").matchAll(
            /registerTool\(\s*"(zalo_[a-z_]+)"/g,
        ),
    ].map((m) => m[1]),
);

const read = (p) => readFileSync(p, "utf8");

describe("skills/ folder", () => {
    it("holds only skill folders, at least the core set", () => {
        assert.deepEqual(
            names.filter((e) => !e.isDirectory()).map((e) => e.name),
            [],
            "files at the top of skills/ would be read as stray content",
        );
        for (const core of [
            "zalo-messaging",
            "zalo-history-search",
            "zalo-sync-media",
            "zalo-groups-friends",
            "zalo-guarded-actions",
            "zalo-routing-agents",
            "zalo-official",
        ]) {
            assert.ok(skills.includes(core), `skills/${core} is missing`);
        }
    });

    it("ships in the npm package", () => {
        const pkg = JSON.parse(read(join(ROOT, "package.json")));
        assert.ok(pkg.files.includes("skills/"), "package.json files lacks skills/");
    });

    it("the tool list it is checked against is the real one", () => {
        // A broken pattern would make every tool check below pass on an empty set.
        assert.ok(TOOLS.size >= 30, `only ${TOOLS.size} tools found in src/mcp/mcp-tools.js`);
        assert.ok(TOOLS.has("zalo_send_message") && TOOLS.has("zalo_inbox"));
    });
});

for (const skill of skills) {
    const dir = join(SKILLS, skill);
    const skillMd = join(dir, "SKILL.md");

    describe(`skills/${skill}`, () => {
        it("has a SKILL.md whose frontmatter clients accept", () => {
            assert.ok(existsSync(skillMd), "no SKILL.md");
            const fm = frontmatter(read(skillMd));
            assert.deepEqual(
                Object.keys(fm).filter((k) => !["name", "description", "metadata"].includes(k)),
                [],
                "only name, description and metadata",
            );
            assert.equal(fm.name, skill, "name is the folder's name");
            assert.match(fm.name, /^[a-z0-9]+(-[a-z0-9]+)*$/, "lowercase letters, digits and single hyphens");
            assert.ok(fm.name.length <= 64, "name of at most 64 characters");
            assert.doesNotMatch(fm.name, /anthropic|claude/, "a reserved word in the name");
            assert.ok(fm.name.startsWith("zalo-"), "one zalo- prefix keeps them together beside other skills");

            assertPlainScalar(fm.description, "description");
            assert.ok(fm.description.length >= 80, "a description precise enough to pick the skill by");
            assert.ok(fm.description.length <= LIMITS.description, `description over ${LIMITS.description}`);
            assert.match(fm.description, /\bUse (it|this skill)\b/, "the description says when to use it");
            assert.doesNotMatch(fm.description, /[<>]/, "no XML tags in a description");

            if (fm.metadata !== undefined) {
                const meta = JSON.parse(fm.metadata);
                assert.equal(typeof meta, "object", "metadata is a JSON object");
            }
        });

        it("has a body after the frontmatter, under the size limits", () => {
            const text = read(skillMd);
            const body = text.replace(/^---\n[\s\S]*?\n---\n/, "");
            assert.match(body, /^\s*# \S/, "the body starts with a heading");
            const size = statSync(skillMd).size;
            assert.ok(size <= LIMITS.skillMd, `SKILL.md is ${size} bytes, over ${LIMITS.skillMd}`);
            const total = filesUnder(dir).reduce((n, f) => n + statSync(f).size, 0);
            assert.ok(total <= LIMITS.skillFolder, `the folder is ${total} bytes, over ${LIMITS.skillFolder}`);
        });

        it("holds only SKILL.md and markdown references, and every link resolves inside the skill", () => {
            for (const f of filesUnder(dir)) {
                const rel = relative(dir, f).split(sep).join("/");
                assert.ok(rel === "SKILL.md" || /^references\/[a-z0-9-]+\.md$/.test(rel), `unexpected file ${rel}`);
                // A `[text](url)` inside a code span is an example of Markdown syntax, not a link.
                const prose = read(f).replace(/`[^`\n]*`/g, "");
                for (const [, target] of prose.matchAll(/\]\(([^)#\s]+)(?:#[^)]*)?\)/g)) {
                    if (/^https:\/\//.test(target)) continue;
                    assert.doesNotMatch(target, /^(\/|\.\.|[a-z]+:)/, `${rel}: link ${target} leaves the skill`);
                    assert.ok(existsSync(join(dirname(f), target)), `${rel}: link ${target} does not resolve`);
                }
            }
        });

        it("names only MCP tools the server registers, and only skills that exist", () => {
            for (const f of filesUnder(dir)) {
                const text = read(f);
                for (const [tool] of text.matchAll(/\bzalo_[a-z_]+[a-z]\b/g)) {
                    assert.ok(TOOLS.has(tool), `${relative(ROOT, f)} names ${tool}, which the server lacks`);
                }
                for (const [, other] of text.matchAll(/\bthe (zalo-[a-z-]+) skill\b/g)) {
                    assert.ok(skills.includes(other), `${relative(ROOT, f)} points at the missing skill ${other}`);
                }
            }
        });

        it("carries no ids, phone numbers, emails, tokens or internal hosts", () => {
            for (const f of filesUnder(dir)) {
                const rel = relative(ROOT, f);
                const text = read(f);
                assert.doesNotMatch(text, /\d{12,}/, `${rel}: a digit run of 12 or more (an id?)`);
                for (const [phone] of text.matchAll(/(?<!\d)(?:\+?84|0)[35789]\d{8}(?!\d)/g)) {
                    assert.ok(["0123456789", "0901234567"].includes(phone), `${rel}: a phone number`);
                }
                assert.doesNotMatch(text, /[\w.+-]+@[a-z0-9-]+\.[a-z]{2,}/i, `${rel}: an email address`);
                assert.doesNotMatch(
                    text,
                    /Bearer\s+(?!\$|<|CHANGE_ME)[A-Za-z0-9._~+/-]{12,}/,
                    `${rel}: a bearer token`,
                );
                assert.doesNotMatch(text, /\b(sk-|ghp_|xox[bp]-|AKIA)[A-Za-z0-9]{8,}/, `${rel}: a secret-shaped token`);
                assert.doesNotMatch(
                    text,
                    /\b(10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+)\b|\.(lan|local|internal|corp)\b/,
                    `${rel}: an internal address`,
                );
            }
        });
    });
}

describe("skills together", () => {
    it("cover every MCP tool the server registers", () => {
        const named = new Set(
            skills.flatMap((s) =>
                filesUnder(join(SKILLS, s)).flatMap((f) => read(f).match(/\bzalo_[a-z_]+[a-z]\b/g) ?? []),
            ),
        );
        assert.deepEqual(
            [...TOOLS].filter((t) => !named.has(t)),
            [],
            "every tool is taught by at least one skill",
        );
    });

    it("stay within the budget clients share", () => {
        const all = skills.flatMap((s) => filesUnder(join(SKILLS, s))).reduce((n, f) => n + statSync(f).size, 0);
        assert.ok(all <= LIMITS.allSkills, `the skills are ${all} bytes, over ${LIMITS.allSkills}`);
        const descriptions = skills.reduce(
            (n, s) => n + frontmatter(read(join(SKILLS, s, "SKILL.md"))).description.length,
            0,
        );
        assert.ok(descriptions <= LIMITS.allDescriptions, `descriptions total ${descriptions} characters`);
    });
});
