/**
 * WINDOWS LIVE TESTING — `knowledge: missing front matter in knowledge\about.md`.
 *
 * The parser is written against `\n`. A Windows checkout writes these files with
 * CRLF (git's `core.autocrlf=true`, `core.eol=crlf`, or the default on a Windows
 * install), so `/^---\n/` never matched `---\r\n`, and the entire knowledge base
 * became unreadable on exactly the platform it was being tested on.
 *
 * Two things are asserted here, because they are two different bugs:
 *
 *   1. THE PARSE. CRLF input must produce the same index as LF input — the same
 *      entries, the same answers, byte for byte, with no `\r` anywhere in a reply.
 *      That is checked against every real `knowledge/*.md` file, not a fixture.
 *
 *   2. THE FAILURE MODE. A knowledge problem must never kill a chat turn. The
 *      first version threw from `termEntry()` — outside any tool guard — so
 *      `runDialog` rejected, the SSE stream ended with a generic error, and the
 *      user's turn produced nothing. Runtime now degrades to an honest abstain
 *      and logs once; the gates still throw, because a CI run that silently
 *      scored an empty knowledge base would pass by answering nothing.
 *
 * The files are simulated by rewriting a temp copy to CRLF; nothing in the repo
 * is modified by these tests.
 */
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  normalizeLineEndings,
  parseKnowledgeFile,
} from "@/server/assistant/knowledge/loader";

const KNOWLEDGE_DIR = path.join(process.cwd(), "knowledge");

function toCRLF(text: string): string {
  return normalizeLineEndings(text).replace(/\n/g, "\r\n");
}

describe("the front-matter parser and CRLF checkouts", () => {
  let dir = "";

  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "kb-crlf-"));
    for (const f of readdirSync(KNOWLEDGE_DIR).filter((x) => x.endsWith(".md"))) {
      writeFileSync(
        path.join(dir, f),
        toCRLF(readFileSync(path.join(KNOWLEDGE_DIR, f), "utf8")),
      );
    }
  });

  afterAll(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("normalises CRLF and lone CR to \\n, and leaves LF alone", () => {
    expect(normalizeLineEndings("a\r\nb\r\n")).toBe("a\nb\n");
    /* old-Mac endings: a real checkout will not produce these, but a file that
     * was passed through a Windows editor can, and it must not split one line */
    expect(normalizeLineEndings("a\rb\r")).toBe("a\nb\n");
    expect(normalizeLineEndings("a\nb\n")).toBe("a\nb\n");
    expect(normalizeLineEndings("a\nb\n")).not.toContain("\r");
  });

  it("parses EVERY knowledge file from a CRLF checkout", () => {
    const files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    expect(files.length, "the repo's knowledge files were not copied").toBeGreaterThan(0);
    for (const f of files) {
      /* this threw `knowledge: missing front matter in …` before the fix */
      const parsed = parseKnowledgeFile(path.join(dir, f));
      expect(parsed.front.id, f).toBe(f.replace(/\.md$/, ""));
      expect(parsed.front.title, f).toBeTruthy();
      expect(parsed.entries.length, f).toBeGreaterThan(0);
      for (const e of parsed.entries) {
        /* a CR anywhere in a served answer is a formatting leak that reaches a
         * patient's screen, so it is asserted, not assumed */
        expect(e.answer, `${f} :: ${e.title}`).not.toContain("\r");
        expect(e.structured, `${f} :: ${e.title}`).not.toContain("\r");
        expect(e.answer.trim().length, `${f} :: ${e.title}`).toBeGreaterThan(0);
        expect(e.keywords.length, `${f} :: ${e.title}`).toBeGreaterThan(0);
        expect(e.sampleQuestions.length, `${f} :: ${e.title}`).toBeGreaterThan(0);
      }
    }
  });

  it("produces the SAME index from CRLF and LF, byte for byte", () => {
    const files = readdirSync(dir).filter((f) => f.endsWith(".md")).sort();
    for (const f of files) {
      const crlf = parseKnowledgeFile(path.join(dir, f));
      const lf = parseKnowledgeFile(path.join(KNOWLEDGE_DIR, f));
      expect(crlf.front, f).toEqual(lf.front);
      expect(crlf.fileId, f).toBe(lf.fileId);
      expect(crlf.entries.length, f).toBe(lf.entries.length);
      for (let i = 0; i < lf.entries.length; i += 1) {
        expect(crlf.entries[i], `${f} entry ${i}`).toEqual(lf.entries[i]);
      }
    }
  });

  it("verifies every real knowledge file parses as shipped", () => {
    /* the repo copy is LF today; this is the "did anyone break a file" check
     * that the CRLF simulation above must never become a way to skip */
    for (const f of readdirSync(KNOWLEDGE_DIR).filter((x) => x.endsWith(".md"))) {
      const parsed = parseKnowledgeFile(path.join(KNOWLEDGE_DIR, f));
      expect(parsed.entries.length, f).toBeGreaterThan(0);
    }
  });

  it("names the file AND the first line when front matter is really missing", () => {
    /* the old message could not tell a CRLF checkout from a file that genuinely
     * has no front matter — the two need different fixes, so say which it is */
    const broken = path.join(dir, "broken.md");
    writeFileSync(broken, "## Orphan entry\n\nNo front matter here.\n");
    expect(() => parseKnowledgeFile(broken)).toThrowError(/missing front matter/);
    expect(() => parseKnowledgeFile(broken)).toThrowError(/Orphan entry/);
  });
});

describe("a knowledge failure degrades, it does not kill the turn", () => {
  /**
   * The runtime contract: `getKnowledge()` never throws, because it is reached
   * from outside any tool guard (the definition path, the topic menu, the index
   * version in /api/health). A tool failure already had a guard; this one did
   * not, and that is how a parse error escaped `/api/chat`.
   *
   * The test has to make the REAL loader fail, not mock its parser: `buildIndex`
   * calls `parseKnowledgeFile` through the module's own binding, so a spy on the
   * export is invisible to it (checked — the spy version passed against the
   * broken build, which makes it worse than no test). Instead the process is
   * pointed at a directory that genuinely cannot be parsed, which is exactly the
   * Windows failure: a `knowledge/` whose files the parser rejects.
   */
  let brokenRoot = "";
  const realCwd = process.cwd();

  beforeAll(() => {
    brokenRoot = mkdtempSync(path.join(tmpdir(), "kb-broken-"));
    const kb = path.join(brokenRoot, "knowledge");
    mkdirSync(kb, { recursive: true });
    /* front matter present, entries malformed: a truncated merge conflict */
    writeFileSync(
      path.join(kb, "about.md"),
      "---\nid: about\ntitle: About\ntags: [about]\nkeywords: [about]\nlast_reviewed: 2026-12-05\n---\n\n## Orphan\n\nno metadata lines at all\n",
    );
    process.chdir(brokenRoot);
  });

  afterAll(() => {
    process.chdir(realCwd);
    if (brokenRoot) rmSync(brokenRoot, { recursive: true, force: true });
  });

  it("getKnowledge() returns an empty index instead of throwing", async () => {
    const loader = await import("@/server/assistant/knowledge/loader");
    loader.resetKnowledgeCache();
    try {
      const data = loader.getKnowledge();
      expect(Array.isArray(data.entries)).toBe(true);
      expect(Array.isArray(data.all)).toBe(true);
      expect(data.entries).toHaveLength(0);
      /* the shape callers index into must still be usable — this is what
       * `avgdl` is read for, and returning undefined here reintroduces the
       * crash from a different direction */
      expect(data.avgdl).toBeGreaterThan(0);
      expect(data.rawVocab.size).toBe(0);
      expect(typeof data.signature).toBe("string");
    } finally {
      loader.resetKnowledgeCache();
    }
  });

  it("the SAME broken directory still throws on the gate path", async () => {
    const loader = await import("@/server/assistant/knowledge/loader");
    loader.resetKnowledgeCache();
    try {
      expect(() => loader.getKnowledgeOrThrow()).toThrowError(/knowledge:/);
    } finally {
      loader.resetKnowledgeCache();
    }
  });

});

describe("the gates read the throwing accessor", () => {
  /* A runtime that degrades is only safe while the GATES still fail loudly: a
   * CI run that silently scored an empty knowledge base would pass every
   * threshold by answering nothing. So the tools that measure quality must be
   * pointing at getKnowledgeOrThrow, and this asserts they are — a future edit
   * that "simplifies" one of them back to getKnowledge() turns a green bank gate
   * into a meaningless one.
   *
   * Asserted outside the chdir'd block above: these are paths relative to the
   * repo, and a test that changes the process directory must not decide what
   * its siblings can read. */
  it("every gate script uses getKnowledgeOrThrow, never the degrading accessor", () => {
    const scripts = [
      "scripts/bank-gate.ts",
      "scripts/eval.ts",
      "scripts/export-topic-sheets.ts",
      "scripts/knowledge-status.ts",
      "scripts/topics-build.ts",
      "scripts/topics-draft.ts",
      "scripts/reindex-knowledge.ts",
      "scripts/r8-approved-diff.ts",
      "scripts/review-import.ts",
    ];
    for (const s of scripts) {
      const src = readFileSync(s, "utf8");
      expect(src, s).toContain("getKnowledgeOrThrow");
      /* no bare getKnowledge() call anywhere in a gate */
      expect(src, s).not.toMatch(/getKnowledge\(\)/);
    }
  });

  it("the startup gate parses the knowledge base before the server binds", () => {
    /* the CRLF bug was invisible at boot and fatal on the first question; the
     * startup check is what turns "fatal later" into "refuses to start" */
    const src = readFileSync("scripts/assert-startup.ts", "utf8");
    expect(src).toContain("getKnowledgeOrThrow()");
    expect(src).toMatch(/knowledge base is unreadable/);
  });
});
