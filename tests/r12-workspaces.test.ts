/**
 * Task 4 — the two new workspaces, tested where they can actually be wrong.
 *
 * `/sight-translation` and `/live-notes` both sit between a person and a patient
 * interaction, so the properties worth pinning are not "does it return
 * something" but:
 *
 *   - the source text is never rewritten (every clause is a substring of input);
 *   - an approved glossary term is locked as written and never invented;
 *   - a high-risk clause cannot be exported without a named sign-off;
 *   - the live-notes extractor never invents a drug, a dose or a number, and a
 *     negation stays attached to what it negates;
 *   - merging is idempotent, and the incremental path stays inside the 20 ms
 *     budget the feature promises.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  analyzeSightTranslation,
  exportReady,
  loadApprovedGlossary,
  segmentClauses,
} from "@/server/workspaces/sight-translation";
import {
  EMPTY_NOTES,
  extractNotes,
  mergeNotes,
  notesToText,
} from "@/server/workspaces/live-notes";

const glossaryMd = readFileSync(path.join(process.cwd(), "knowledge", "glossary.md"), "utf8");
const glossary = loadApprovedGlossary(glossaryMd);

const FORM = `Discharge summary

1. Medication
Take amoxicillin 500 mg three times a day for 5 days. Paracetamol 1 g by mouth as needed.

2. Allergies
The patient reports a penicillin allergy and does not agree to any penicillin-based course.

3. Consent
I agree to the procedure being interpreted. A follow-up appointment is booked for 12/03/2026 at 9:30 am.
`;

describe("sight translation — segmentation", () => {
  it("splits a form into clauses without changing a single character", () => {
    const clauses = segmentClauses(FORM);
    expect(clauses.length).toBeGreaterThan(3);
    for (const c of clauses) {
      expect(FORM).toContain(c.text);
    }
    /* every sentence of the input survives somewhere in the output */
    expect(clauses.map((c) => c.text).join(" ").replace(/\s+/g, " ")).toContain(
      "amoxicillin 500 mg three times a day",
    );
  });

  it("keeps headings available so the review table can group by section", () => {
    const doc = analyzeSightTranslation(FORM, { glossary });
    const headings = doc.clauses.map((c) => c.heading).filter(Boolean);
    expect(headings.length).toBeGreaterThan(0);
    expect(headings.join(" ")).toMatch(/medication|allerg/i);
  });

  it("never rewrites the text it was given", () => {
    const doc = analyzeSightTranslation(FORM, { glossary });
    for (const clause of doc.clauses) {
      expect(FORM).toContain(clause.text);
    }
  });
});

describe("sight translation — glossary lock", () => {
  it("loads approved terms only, straight from knowledge/glossary.md", () => {
    expect(glossary.length).toBeGreaterThan(10);
    for (const hit of glossary) {
      expect(hit.approved.length).toBeGreaterThan(0);
      /* the approved rendering is quoted from the file, not generated */
      expect(glossaryMd).toContain(hit.term);
    }
  });

  it("locks a term a clause actually contains, and nothing else", () => {
    const doc = analyzeSightTranslation("The interpreter will arrive at the clinic.", { glossary });
    const locked = doc.clauses.flatMap((c) => c.glossary);
    expect(locked.length).toBeGreaterThan(0);
    for (const hit of locked) {
      const clause = doc.clauses.find((c) => c.glossary.includes(hit))!;
      expect(clause.text.toLowerCase()).toContain(hit.term.toLowerCase());
    }
  });

  it("does not double-count the same approved heading twice in one clause", () => {
    const doc = analyzeSightTranslation("Interpreter and interpreter again.", { glossary });
    const approved = doc.clauses[0]!.glossary.map((g) => g.approved);
    expect(new Set(approved).size).toBe(approved.length);
  });
});

describe("sight translation — risk flags and sign-off", () => {
  it("flags doses, numbers, allergies, negations and dates as high risk", () => {
    const doc = analyzeSightTranslation(FORM, { glossary });
    const kinds = new Set(doc.clauses.flatMap((c) => c.risks.map((r) => r.kind)));
    expect(kinds.has("dosage")).toBe(true);
    expect(kinds.has("number")).toBe(true);
    expect(kinds.has("allergy")).toBe(true);
    expect(kinds.has("negation")).toBe(true);
    expect(kinds.has("date_time")).toBe(true);
    for (const c of doc.clauses) {
      for (const r of c.risks) expect(r.severity).toBe("high");
    }
  });

  it("blocks the export until every risky clause carries a name", () => {
    const doc = analyzeSightTranslation(FORM, { glossary });
    const risky = doc.clauses.filter((c) => c.signOffRequired);
    expect(risky.length).toBeGreaterThan(0);

    const empty = exportReady(doc, {});
    expect(empty.ready).toBe(false);
    expect(empty.missing).toEqual(risky.map((c) => c.id));

    /* a blank name is not a signature */
    const blank = Object.fromEntries(
      risky.map((c) => [c.id, { name: "   ", at: new Date().toISOString() }]),
    );
    expect(exportReady(doc, blank).ready).toBe(false);

    const signed = Object.fromEntries(
      risky.map((c) => [c.id, { name: "R. Ahmed", at: new Date().toISOString() }]),
    );
    expect(exportReady(doc, signed)).toEqual({ ready: true, missing: [] });
  });

  it("says what it refuses to do in the document itself", () => {
    const doc = analyzeSightTranslation(FORM, { glossary });
    expect(doc.disclaimer.length).toBeGreaterThan(40);
    expect(doc.disclaimer.toLowerCase()).toMatch(/sign|review/);
  });
});

const CONSULT = `The patient says the fever started on 12/03/2026 and the appointment is Tuesday at 9:30 am.
I am taking paracetamol 500 mg twice a day for 5 days.
Also amoxicillin 250 mg three times a day.
No known allergies. She has a rash after ibuprofen — stop that.
There is no history of bleeding and she denies chest pain.`;

describe("live notes — extraction", () => {
  it("pulls each medication with its dose and frequency", () => {
    const notes = extractNotes(CONSULT);
    const names = notes.medications.map((m) => m.name.toLowerCase());
    expect(names).toContain("paracetamol");
    expect(names).toContain("amoxicillin");
    const para = notes.medications.find((m) => m.name.toLowerCase() === "paracetamol")!;
    expect(para.dose).toMatch(/500\s?mg/i);
    expect(para.frequency).toMatch(/twice/i);
    expect(para.duration).toMatch(/5\s?days/i);
  });

  it("does not list a drug that appears only as a reaction", () => {
    const notes = extractNotes("She has a rash after ibuprofen — stop that.");
    expect(notes.medications.map((m) => m.name.toLowerCase())).not.toContain("ibuprofen");
  });

  it("keeps the date, the day and the time, and normalises the date readably", () => {
    const notes = extractNotes(CONSULT);
    const raw = notes.numbers.map((n) => n.raw).join(" | ");
    expect(raw).toMatch(/12\/03\/2026/);
    expect(raw).toMatch(/9:30/);
    const date = notes.numbers.find((n) => n.raw.includes("12/03/2026"))!;
    expect(date.normalized).toBeTruthy();
    /* DD/MM/YYYY — the day must not become the month */
    expect(date.normalized).toContain("2026-03-12");
  });

  it("records allergies, symptoms and negations separately", () => {
    const notes = extractNotes(CONSULT);
    const texts = notes.allergies.map((a) => a.text.toLowerCase());
    expect(notes.allergies.length).toBeGreaterThan(0);
    expect(notes.allergies.some((a) => a.kind === "negation")).toBe(true);
    expect(texts.join(" ")).toMatch(/allerg|bleeding|chest pain/);
  });

  it("never invents a value: every entry is a substring of the transcript", () => {
    const notes = extractNotes(CONSULT);
    const lower = CONSULT.toLowerCase();
    for (const m of notes.medications) expect(lower).toContain(m.name.toLowerCase());
    for (const n of notes.numbers) expect(lower).toContain(n.raw.toLowerCase());
    for (const a of notes.allergies) expect(lower).toContain(a.text.toLowerCase());
    for (const v of notes.verify) expect(lower).toContain(v.text.toLowerCase());
  });

  it("sends an unclear term to verify instead of guessing a drug", () => {
    const notes = extractNotes("She takes xyzzycillin 500 mg daily.");
    expect(notes.medications.map((m) => m.name.toLowerCase())).not.toContain("xyzzycillin");
    expect(notes.verify.length).toBeGreaterThan(0);
    expect(notes.verify.map((v) => v.reason.toLowerCase()).join(" ")).toMatch(/dose|drug|name|verify/);
  });
});

describe("live notes — incremental merge", () => {
  it("is idempotent: merging the same line twice changes nothing", () => {
    const once = mergeNotes(EMPTY_NOTES, "Paracetamol 500 mg twice a day for 3 days.");
    const twice = mergeNotes(once, "Paracetamol 500 mg twice a day for 3 days.");
    expect(twice.medications.length).toBe(once.medications.length);
    expect(twice.medications[0]!.dose).toBe(once.medications[0]!.dose);
  });

  it("matches a single full extraction when the same lines arrive one by one", () => {
    const lines = CONSULT.split("\n").filter(Boolean);
    const incremental = lines.reduce((acc, line) => mergeNotes(acc, line), EMPTY_NOTES);
    const whole = extractNotes(CONSULT);
    expect(incremental.medications.map((m) => m.name)).toEqual(whole.medications.map((m) => m.name));
    expect(incremental.numbers.map((n) => n.raw)).toEqual(whole.numbers.map((n) => n.raw));
    expect(incremental.allergies.map((a) => a.text)).toEqual(whole.allergies.map((a) => a.text));
  });

  it("exports the four lists as plain text", () => {
    const text = notesToText(extractNotes(CONSULT));
    expect(text).toMatch(/paracetamol/i);
    expect(text).toMatch(/12\/03\/2026/);
    expect(text.split("\n").length).toBeGreaterThan(4);
  });

  it("stays inside the 20 ms budget: full pass on a 50-line consult, and one new line", () => {
    const line =
      "Patient reports headache, no fever, takes paracetamol 500 mg twice a day for 3 days, follow-up Tuesday at 9:30 am.";
    const consult = Array.from({ length: 50 }, () => line).join("\n");

    /* warm up the regexes so the measurement is not the first-call JIT */
    extractNotes(consult);

    const fullStart = performance.now();
    extractNotes(consult);
    const full = performance.now() - fullStart;
    expect(full).toBeLessThan(20);

    const base = extractNotes(consult);
    const incStart = performance.now();
    mergeNotes(base, "Also amoxicillin 250 mg three times a day for 5 days.");
    const incremental = performance.now() - incStart;
    expect(incremental).toBeLessThan(20);
  });

  it("is empty, not wrong, on an empty transcript", () => {
    expect(extractNotes("")).toEqual(EMPTY_NOTES);
    expect(notesToText(EMPTY_NOTES)).not.toMatch(/paracetamol|mg/);
  });
});
