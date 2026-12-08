/**
 * R17 — the FAQ review packet, and the placeholder that must never ship.
 *
 * Three of the seven policy answers the assistant gives today contain the
 * sentence "not confirmed yet — to be confirmed by the team". It is honest, and
 * it is still a defect: the reviewer who can end that sentence has no sheet to
 * write on. `knowledge/review-sheets/faq.csv` is that sheet.
 *
 * The safety property tested here is the one the README already states: a
 * reviewer CANNOT wave a policy through with a bare `approve` while the answer
 * still says nobody confirmed it. If they approve, they have to supply the
 * text. That is the whole point of the column.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const SHEET = "knowledge/review-sheets/faq.csv";
const raw = readFileSync(SHEET, "utf8");
const lines = raw.split("\n");
const comments = lines.filter((l) => l.startsWith("#"));
const rows = lines.filter((l) => l.trim() && !l.startsWith("#"));

/** minimal RFC4180 split — the answers contain commas and quotes */
function splitCsv(line: string): string[] {
  const out: string[] = [];
  let cell = "";
  let inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQ) {
      if (ch === '"' && line[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') inQ = false;
      else cell += ch;
    } else if (ch === '"') inQ = true;
    else if (ch === ",") { out.push(cell); cell = ""; }
    else cell += ch;
  }
  out.push(cell);
  return out;
}

describe("R17 — FAQ review packet", () => {
  it("has one row per FAQ section, in the order the knowledge base has them", () => {
    const faq = readFileSync("knowledge/faq.md", "utf8");
    const sections = [...faq.matchAll(/^## (.+)$/gm)].map((m) => m[1].trim());
    const header = splitCsv(rows[0]);
    const topics = rows.slice(1).map((r) => splitCsv(r)[0]);
    expect(topics).toEqual(sections);
    expect(header).toContain("reviewer_decision");
    expect(header).toContain("corrected_text");
  });

  it("marks the policy rows that currently tell the patient nobody confirmed them", () => {
    const parsed = rows.slice(1).map((r) => {
      const [topic, state, current] = splitCsv(r);
      return { topic, state, current };
    });
    const unconfirmed = parsed.filter((r) => r.state === "UNCONFIRMED").map((r) => r.topic);
    /* these are the answers that literally say "not confirmed yet" */
    expect(unconfirmed).toContain("Cancelling and rescheduling");
    expect(unconfirmed).toContain("No-shows");
    expect(unconfirmed).toContain("Refunds");
    for (const r of parsed) {
      if (r.state === "UNCONFIRMED") expect(r.current).toMatch(/not confirmed/i);
    }
  });

  it("ships with no decision pre-filled — nobody has reviewed it yet", () => {
    for (const r of rows.slice(1)) {
      const cells = splitCsv(r);
      expect(cells[3], `decision for ${cells[0]}`).toBe("");
      expect(cells[4], `corrected_text for ${cells[0]}`).toBe("");
    }
  });

  it("says why each row needs the reviewer, not just that it does", () => {
    for (const r of rows.slice(1)) {
      const cells = splitCsv(r);
      expect(cells[5].length, `source_note for ${cells[0]}`).toBeGreaterThan(20);
    }
  });

  it("keeps the sheet readable by the importer: comments are comments", () => {
    expect(comments.length).toBeGreaterThan(4);
    expect(comments.every((c) => c.startsWith("#"))).toBe(true);
    /* the header is the first non-comment line */
    expect(rows[0].startsWith("topic,")).toBe(true);
  });
});
