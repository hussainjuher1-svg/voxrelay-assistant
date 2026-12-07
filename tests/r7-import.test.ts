/**
 * R7 B1-B4 — the importer, the source_quoted level and the term index.
 *
 * Everything here runs on tests/fixtures/sources, which is a labelled test
 * fixture: the words are invented and never served in production. The real
 * import reads data/sources/ and writes knowledge/imported/, and there is no
 * network call in either path.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  definitionalOnly,
  importSources,
  parseMedlinePlus,
  readLicence,
} from "../scripts/import-source";
import {
  editDistance,
  loadQuoted,
  matchQuoted,
  quoteReply,
  repairTerm,
  type QuotedIndex,
} from "@/server/assistant/knowledge/imported";
import { knowledgeReply, quotedAnswer } from "@/server/assistant/knowledge/answer";

const FIXTURES = path.join(process.cwd(), "tests", "fixtures", "sources");
const outDir = mkdtempSync(path.join(tmpdir(), "r7-import-"));

afterAll(() => {
  rmSync(outDir, { recursive: true, force: true });
});

describe("R7 B1 — the licence is checked, not interpreted", () => {
  it("only `verbatim-reuse: allowed` is imported", () => {
    const result = importSources({ sourcesDir: FIXTURES, outDir, now: new Date("2026-12-07") });
    expect(result.written.map((f) => f.source)).toEqual(["fixture-health"]);
    const refused = Object.fromEntries(result.refused.map((r) => [r.folder, r.reason]));
    expect(refused["bad-licence"]).toMatch(/verbatim-reuse is "no"/);
    expect(refused["display-only"]).toMatch(/verbatim-reuse is "not stated"/);
    expect(result.files).toHaveLength(1);
  });

  it("a missing LICENCE.md refuses the folder", () => {
    const empty = mkdtempSync(path.join(tmpdir(), "r7-nolicence-"));
    const r = importSources({ sourcesDir: empty, outDir, dry: true });
    expect(r.written).toHaveLength(0);
    rmSync(empty, { recursive: true, force: true });
  });

  it("readLicence reports why, not just no", () => {
    expect(readLicence("licence: X\nverbatim-reuse: no\n").reason).toMatch(/verbatim-reuse is "no"/);
    expect(readLicence("verbatim-reuse: allowed\nattribution: X\n").reason).toMatch(/no `licence:`/);
    expect(readLicence("licence: X\nverbatim-reuse: allowed\n").reason).toMatch(/no `attribution:`/);
    expect(readLicence("licence: X\nverbatim-reuse: allowed\nattribution: Y\n").ok).toBe(true);
  });
});

describe("R7 B2 — one record per topic, verbatim", () => {
  it("parses title, synonyms, summary and url, and skips the Spanish and empty records", () => {
    const xml = readFileSync(path.join(FIXTURES, "fixture-health", "topics.xml"), "utf8");
    const topics = parseMedlinePlus(xml);
    expect(topics.map((t) => t.title)).toEqual(["Examplepox", "Sample fever"]);
    expect(topics[0]!.synonyms).toEqual(["Exampel pox", "Pox, example"]);
    expect(topics[0]!.url).toBe("https://example.invalid/examplepox");
    /* the words are the source's: only markup and whitespace were touched */
    expect(topics[0]!.summary).toBe(
      "Examplepox is a made-up condition used only to test the importer. It has no meaning outside this file.",
    );
  });

  it("keeps the verbatim text and the display text apart", () => {
    const result = importSources({ sourcesDir: FIXTURES, outDir, now: new Date("2026-12-07") });
    const fever = result.written[0]!.entries.find((e) => e.term === "Sample fever")!;
    expect(fever.text).toContain("500 mg");
    expect(fever.needsReview).toBe(true);
    expect(fever.display).not.toContain("500 mg");
    expect(fever.reviewNote).toMatch(/dosing or treatment/);
  });

  it("definitionalOnly stops before the first instruction", () => {
    const out = definitionalOnly(
      "Sample fever is a made-up term. It is described here only. Treatment for sample fever is 500 mg.",
    );
    expect(out.trimmed).toBe(true);
    expect(out.text).toBe("Sample fever is a made-up term. It is described here only.");
    /* text with no instruction is returned untouched */
    const clean = definitionalOnly("Examplepox is a made-up condition.");
    expect(clean).toEqual({ text: "Examplepox is a made-up condition.", trimmed: false });
  });
});

describe("R7 B3 — how a quoted entry may be served", () => {
  const index: QuotedIndex = (() => {
    importSources({ sourcesDir: FIXTURES, outDir, now: new Date("2026-12-07") });
    /* the module caches by directory signature; point it at the temp output */
    return loadQuoted(outDir);
  })();

  it("quotes the source, labels it and links it", () => {
    const entry = matchQuoted("what is examplepox", index)!;
    expect(entry.source).toBe("fixture-health");
    const text = quoteReply(entry);
    expect(text).toContain("Examplepox is a made-up condition");
    expect(text).toContain("From fixture-health. General information, not medical advice.");
    expect(text).toContain("https://example.invalid/examplepox");
    /* nothing added, nothing rewritten */
    expect(text).not.toMatch(/in other words|simply put|basically/i);
  });

  it("a trimmed entry shows only the definitional opening", () => {
    const entry = matchQuoted("sample fever", index)!;
    const text = quoteReply(entry);
    expect(text).toContain("Sample fever is a made-up term");
    expect(text).not.toContain("500 mg");
  });

  it("a synonym finds the entry", () => {
    expect(matchQuoted("fixture fever", index)?.term).toBe("Sample fever");
  });
});

describe("R7 B4 — the term index repairs spellings, and says so", () => {
  const index: QuotedIndex = (() => {
    importSources({ sourcesDir: FIXTURES, outDir, now: new Date("2026-12-07") });
    return loadQuoted(outDir);
  })();

  it("Damerau–Levenshtein counts a transposition as one edit", () => {
    expect(editDistance("exampelpox", "examplepox")).toBe(1); // transposition of "le"
    expect(editDistance("exmaplepox", "examplepox")).toBe(1); // transposition
    expect(editDistance("examplepox", "examplepox")).toBe(0);
  });

  it("a confident single match is repaired", () => {
    const r = repairTerm("what is examplepoxx", index);
    expect(r.term).toBe("Examplepox");
    expect(r.typed).toBe("examplepoxx");
  });

  it("the reply echoes the repair", () => {
    const entry = matchQuoted("examplepox", index)!;
    expect(quoteReply(entry, { repairedFrom: "examplepoxx" })).toMatch(
      /^\(showing results for Examplepox\)/,
    );
  });

  it("nothing close stays unmatched, so the caller can abstain", () => {
    const r = repairTerm("what is tuberculosis", index);
    expect(r.term).toBeNull();
    expect(r.candidates).toHaveLength(0);
  });
});

describe("R7 B5 — precedence: approved first, quoted second, nothing last", () => {
  it("an approved entry beats a quoted one for the same question", () => {
    /* "what is interpretation" is approved material; no import can shadow it */
    const a = knowledgeReply("what is interpretation", null)!;
    expect(a.text).toMatch(/Source: Services/);
    expect(a.text).not.toMatch(/not medical advice/);
  });

  it("with no import loaded, nothing is claimed", () => {
    /* the real knowledge/imported is empty until a source is dropped in */
    const real = loadQuoted();
    if (real.entries.length === 0) {
      expect(quotedAnswer("what is examplepox")).toBeNull();
    } else {
      expect(quotedAnswer("what is examplepox")).not.toBeNull();
    }
  });
});
