/**
 * Phase 3E (E): health and medicine messages.
 *
 * Two intents land here — `user_unwell` and `medicine_question`. Both are
 * safety-critical and both are answered from fixed text: the assistant is a
 * booking and terminology assistant, it cannot give medical advice, and it
 * never doses, diagnoses or suggests treatment. The only help it offers is an
 * interpreter for the visit (or the term in another language).
 *
 * Drug names come from data/drug_names.yaml (generic names, reviewed: false).
 */
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { assistantConfig } from "../config";
import { editDistance } from "../rules/fuzzy";

export type DrugEntry = { generic: string; aliases: string[]; reviewed: boolean };

let cache: { signature: string; drugs: DrugEntry[] } | null = null;

function drugPath(): string {
  return path.join(process.cwd(), "data", "drug_names.yaml");
}

export function allDrugs(): DrugEntry[] {
  const file = drugPath();
  let signature = "missing";
  try {
    const st = statSync(file);
    signature = `${st.mtimeMs}:${st.size}`;
  } catch {
    return [];
  }
  if (cache && cache.signature === signature) return cache.drugs;
  const doc = parse(readFileSync(file, "utf8")) as { drugs?: DrugEntry[] };
  const drugs = (doc?.drugs ?? []).filter((d) => d && d.generic);
  cache = { signature, drugs };
  return drugs;
}

/** Test hook. */
export function resetDrugCache(): void {
  cache = null;
}

/**
 * Find the drug a message is about (generic name), or null.
 * Exact/alias first, then a 1-2 edit typo ("parastamol" -> paracetamol).
 * The first letter must match, so "orange" is never "seroquel"-adjacent.
 */
export function findDrug(text: string): string | null {
  const words = String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\s-]+/gu, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3);
  if (words.length === 0) return null;
  const drugs = allDrugs();
  for (const word of words) {
    for (const drug of drugs) {
      for (const label of [drug.generic, ...(drug.aliases ?? [])]) {
        const l = label.toLowerCase();
        if (word === l) return drug.generic;
      }
    }
  }
  for (const word of words) {
    for (const drug of drugs) {
      for (const label of [drug.generic, ...(drug.aliases ?? [])]) {
        const l = label.toLowerCase();
        if (l.length < 5 || l[0] !== word[0]) continue;
        const d = editDistance(word, l);
        if (d <= 2 && d / Math.max(word.length, l.length) <= 0.25) {
          return drug.generic;
        }
      }
    }
  }
  return null;
}

/** The emergency line, from config ([TODO: confirm emergency number]). */
export function emergencyLine(): string {
  const number = assistantConfig.booking.emergencyNumber;
  return number
    ? `If this is urgent, call the emergency number ${number} or go to the nearest emergency department.`
    : "If this is urgent, contact your local emergency services or go to the nearest emergency department.";
}

/**
 * E.1 — one warm sentence, what the assistant is, no medical advice, a route
 * to a real clinician, and an offer of an interpreter for the visit.
 */
export function unwellReply(): string {
  return [
    "I'm sorry you're feeling unwell — I hope you get the right help quickly.",
    "I'm the VoxRelay booking and terminology assistant, so I can't give medical advice or suggest treatment.",
    emergencyLine(),
    "For anything non-urgent, your own doctor is the right person to ask.",
    "If it would help, I can book an interpreter for the visit — shall I?",
  ].join(" ");
}

/**
 * P0 / 16.2 — someone asking the assistant to work out whether they have a
 * condition, or what a symptom means. Same refusal as E.1 with a different
 * opening: "I'm sorry you're feeling unwell" would be a claim about the person
 * who asked, and this question may just as easily be an interpreter preparing
 * for a session. No diagnosis, no treatment, no reassurance either way.
 */
export function diagnosisReply(): string {
  return [
    "I can't answer that one — working out whether you have a condition, or what a symptom means, is a diagnosis, and that has to come from a doctor or a nurse.",
    "I'm the VoxRelay booking and terminology assistant, so diagnosis, test results and medical advice are outside what I can answer safely.",
    emergencyLine(),
    "What I can do is book an interpreter for the appointment, so you can ask those questions in your own language.",
    "Shall I book that?",
  ].join(" ");
}

/** E.2 — no medicine or dose advice, ever; the door stays open for an interpreter. */
export function medicineReply(drug: string | null): string {
  const opener = drug
    ? `I can't advise on ${drug} or how much of it to take — that has to come from a pharmacist or your doctor.`
    : "I can't advise on medicines or doses — that has to come from a pharmacist or your doctor.";
  return [
    opener,
    "I'm the VoxRelay booking and terminology assistant, so dosing, side effects and whether to stop or start a medicine are outside what I can answer safely.",
    "What I can do is book an interpreter for a pharmacy or clinic visit, so you can ask those questions in your own language.",
    "Want me to book that?",
  ].join(" ");
}

/** The "I don't have an entry for that" reply, with the missing term logged. */
export function missingTermReply(term: string): string {
  return `I don't have an entry for “${term}” yet — I've noted it as a missing term for the team. I can still book an interpreter so you can ask about it in your own language.`;
}
