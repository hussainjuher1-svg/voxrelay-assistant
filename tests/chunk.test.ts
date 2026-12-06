import { describe, expect, it } from "vitest";
import {
  chunkText,
  parseBlocks,
  contentForEmbedding,
} from "@/server/ingest/chunk";
import { cleanText } from "@/server/ingest/clean";
import { estimateTokens } from "@/server/lib/tokens";

/** Build a long, sectioned document ~ enough for several chunks. */
function longDoc(sections = 8): string {
  const parts: string[] = ["# Test Handbook (SAMPLE)"];
  for (let s = 1; s <= sections; s++) {
    parts.push(`\n## Section ${s}\n`);
    for (let p = 1; p <= 6; p++) {
      parts.push(
        `Paragraph ${s}.${p}: Lorem ipsum dolor sit amet, consectetur adipiscing elit. ` +
          `Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. ` +
          `Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut ` +
          `aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in ` +
          `voluptate velit esse cillum dolore eu fugiat nulla pariatur. ` +
          `Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia ` +
          `deserunt mollit anim id est laborum. Extra words follow to thicken the block ` +
          `so packing behaviour is realistic for a five-hundred token target range here.\n`,
      );
    }
  }
  return parts.join("\n");
}

describe("cleanText (§9)", () => {
  it("normalizes Unicode to NFC", () => {
    const decomposed = "é"; // é decomposed
    expect(cleanText(decomposed)).toBe("é");
  });

  it("strips repeated headers/footers", () => {
    const doc = [
      "VoxRelay Confidential Header",
      "Page one content goes here.",
      "VoxRelay Confidential Header",
      "Page two content goes here.",
      "VoxRelay Confidential Header",
      "Page three content goes here.",
    ].join("\n");
    const out = cleanText(doc);
    expect(out).not.toContain("VoxRelay Confidential Header");
    expect(out).toContain("Page one content");
    expect(out).toContain("Page three content");
  });

  it("drops markdown table separator rows but keeps rows", () => {
    const doc = "| A | B |\n|---|---|\n| 1 | 2 |";
    const out = cleanText(doc);
    expect(out).not.toContain("|---|");
    expect(out).toContain("| 1 | 2 |");
  });

  it("collapses runs of blank lines", () => {
    const out = cleanText("a\n\n\n\n\nb");
    expect(out).toBe("a\n\nb");
  });
});

describe("parseBlocks (§9 structure-aware)", () => {
  it("recognizes headings, paragraphs, list items and table rows", () => {
    const blocks = parseBlocks(
      "# Title\n\nSome paragraph.\n\n- item one\n- item two\n\n| a | b |\n| c | d |",
    );
    expect(blocks[0]).toMatchObject({ kind: "heading", level: 1, text: "Title" });
    expect(blocks.some((b) => b.kind === "paragraph")).toBe(true);
    expect(blocks.filter((b) => b.kind === "list_item")).toHaveLength(2);
    expect(blocks.filter((b) => b.kind === "table_row")).toHaveLength(2);
  });

  it("never splits a numbered list item (atomic blocks)", () => {
    const item = "1. This is a long numbered item that keeps going and going with many words";
    const blocks = parseBlocks(`${item}\n2. Second item`);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.text).toBe(item);
  });
});

describe("chunkText (§9)", () => {
  it("produces heading_path like 'Cancellation > Late cancellation'", () => {
    // Two exact ~400-token paragraphs force a chunk close at 800 tokens,
    // so the "## Late cancellation" heading deterministically starts chunk 2.
    const para = "word ".repeat(320); // 1600 chars = 400 tokens
    const doc = `# Cancellation\n\n${para}\n\n${para}\n\n## Late cancellation\n\n${para}\n\n${para}`;
    const chunks = chunkText(doc);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    const withPath = chunks.find((c) =>
      c.headingPath.includes("Late cancellation"),
    );
    expect(withPath).toBeDefined();
    expect(withPath!.headingPath).toBe("Cancellation > Late cancellation");
    // first chunk belongs to the top-level heading
    expect(chunks[0]!.headingPath).toBe("Cancellation");
  });

  it("keeps table rows whole — no chunk contains a truncated row", () => {
    const rows = Array.from(
      { length: 40 },
      (_, i) => `| row ${i} | value ${i} |`,
    );
    const doc = `# Table Doc\n\n${rows.join("\n")}`;
    const chunks = chunkText(doc);
    for (const row of rows) {
      const owners = chunks.filter((c) => c.content.includes(row.trim()));
      expect(owners.length).toBeGreaterThanOrEqual(1);
    }
    // no chunk may contain a broken row fragment like "| row 12 | val"
    for (const c of chunks) {
      for (const line of c.content.split("\n")) {
        if (line.includes("| row ")) {
          expect(line).toMatch(/^\| row \d+ \| value \d+ \|$/);
        }
      }
    }
  });

  it("keeps numbered list items whole", () => {
    const items = Array.from(
      { length: 30 },
      (_, i) => `${i + 1}. Step number ${i + 1} with a reasonably long instruction text`,
    );
    const doc = `# Steps\n\n${items.join("\n")}`;
    const chunks = chunkText(doc);
    for (const item of items) {
      expect(chunks.some((c) => c.content.includes(item))).toBe(true);
    }
  });

  it("targets 500–800 tokens for long documents", () => {
    const chunks = chunkText(longDoc(10));
    expect(chunks.length).toBeGreaterThan(1);
    const inRange = chunks.filter((c) => c.tokenCount >= 500 && c.tokenCount <= 800);
    // most chunks should land in range; single atomic oversize blocks are exempt
    expect(inRange.length / chunks.length).toBeGreaterThanOrEqual(0.7);
    for (const c of chunks) {
      expect(c.tokenCount).toBeLessThanOrEqual(800 + 200);
    }
  });

  it("overlaps consecutive chunks by 10–15% of the previous chunk", () => {
    const chunks = chunkText(longDoc(12));
    expect(chunks.length).toBeGreaterThan(2);
    let pairsWithOverlap = 0;
    for (let i = 1; i < chunks.length; i++) {
      const prev = chunks[i - 1]!;
      const cur = chunks[i]!;
      // shared tail: longest prefix of cur that is a suffix of prev
      let overlapChars = 0;
      const maxCheck = Math.min(prev.content.length, cur.content.length, 4000);
      for (let n = 1; n <= maxCheck; n++) {
        if (prev.content.endsWith(cur.content.slice(0, n))) overlapChars = n;
      }
      if (overlapChars === 0) continue;
      pairsWithOverlap += 1;
      const overlapTokens = estimateTokens(cur.content.slice(0, overlapChars));
      const pct = (overlapTokens / prev.tokenCount) * 100;
      expect(pct).toBeGreaterThanOrEqual(8);
      expect(pct).toBeLessThanOrEqual(20);
    }
    // most consecutive pairs must actually carry overlap
    expect(pairsWithOverlap / (chunks.length - 1)).toBeGreaterThanOrEqual(0.7);
  });

  it("contentForEmbedding = title + heading path + content", () => {
    const out = contentForEmbedding("Doc (SAMPLE)", "A > B", "body text");
    expect(out).toBe("Doc (SAMPLE)\nA > B\nbody text");
  });

  it("is deterministic — same input, same chunks", () => {
    const doc = longDoc(5);
    expect(chunkText(doc)).toEqual(chunkText(doc));
  });
});
