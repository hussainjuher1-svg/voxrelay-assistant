/**
 * R18 — the review-sheet parser and its own comment lines.
 *
 * Every sheet this project generates opens with `#` lines that explain the
 * sheet. The parser did not strip them, so each comment became a row of
 * whatever width its prose happened to have. The rows were then dropped by the
 * width filter — which looked harmless — except `review-import` counts data
 * lines independently and therefore warned
 *
 *     warning: …/sheet-01.csv: 12 row(s) skipped — wrong number of columns
 *
 * on EVERY correctly generated sheet, including the 200-row one reviewers
 * actually receive. A real corrupt row would have been one more line in that
 * noise, and the warning exists precisely so that cannot happen.
 *
 * These tests pin: comments vanish, commas inside comments do not fool it, a
 * `#` inside a quoted answer is still data, and a genuinely short row is still
 * counted.
 */
import { describe, expect, it } from "vitest";
import { parseCsv } from "../scripts/topics-build";

describe("R18 — parseCsv", () => {
  it("drops leading # comment lines, commas and all", () => {
    const csv = [
      "# group: Test · status: DRAFT, with a comma, and another",
      "# a second comment",
      "topic,decision,text",
      "alpha,approve,first",
      "beta,edit,\"has, commas\"",
    ].join("\n");
    const rows = parseCsv(csv);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual({ topic: "alpha", decision: "approve", text: "first" });
    expect(rows[1].text).toBe("has, commas");
    /* no comment leaked into any cell */
    expect(JSON.stringify(rows)).not.toContain("group:");
  });

  it("keeps a # inside a quoted field — that is an answer, not a comment", () => {
    const csv = [
      "topic,text",
      'alpha,"mark it #2 on the form"',
    ].join("\n");
    expect(parseCsv(csv)[0].text).toBe("mark it #2 on the form");
  });

  it("survives CRLF and a BOM, as the real sheets have both", () => {
    const csv = "\uFEFF# comment\r\ntopic,text\r\nalpha,ok\r\n";
    expect(parseCsv(csv)).toEqual([{ topic: "alpha", text: "ok" }]);
  });

  it("still refuses a genuinely malformed row rather than merging it", () => {
    const csv = ["topic,a,b", "alpha,1,2", "short,1"].join("\n");
    const rows = parseCsv(csv);
    expect(rows).toHaveLength(1);
    expect(rows[0].topic).toBe("alpha");
  });

  it("parses every sheet the repo ships without a single skipped row", () => {
    const fs = require("node:fs") as typeof import("node:fs");
    const files = [
      "knowledge/review-sheets/faq.csv",
      "knowledge/review-sheets/r9/core-skills.csv",
      "knowledge/review-sheets/sheet-01.csv",
    ];
    for (const f of files) {
      const text = fs.readFileSync(f, "utf8").replace(/^\uFEFF/, "");
      const all = text.split(/\r?\n/).filter((l) => l.trim() && !l.trimStart().startsWith("#"));
      const parsed = parseCsv(text);
      expect(parsed.length, `${f}: ${all.length - 1} data lines vs ${parsed.length} rows`).toBe(
        all.length - 1,
      );
    }
  });
});
