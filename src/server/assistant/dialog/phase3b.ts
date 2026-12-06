/**
 * Phase 3B helpers: repeat formatting, style transforms, offer matching,
 * continuation words. Pure functions — the machine wires them in.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";

/* ------------------------------------------------------------------ */
/* repeat detection (fix 4)                                            */
/* ------------------------------------------------------------------ */

export const REPEAT_WINDOW = 5;

/** Intents whose replies participate in repeat formatting (social replies
 * like greeting/complaint/thanks are excluded — they are not "answers"). */
export const REPEAT_INTENTS = new Set([
  "capabilities",
  "help_locate",
  "terminology_request",
]);

export function repeatCount(
  recent: Array<{ kind: string; id: string; turn: number }>,
  kind: string,
  id: string,
  currentTurn: number,
): number {
  return recent.filter(
    (r) => r.kind === kind && r.id === id && currentTurn - r.turn <= REPEAT_WINDOW,
  ).length;
}

/** Split into sentences, keep at most 5, number them. */
export function toSteps(text: string, maxLines = 5): string {
  const sourceLine = text.match(/\n\nSource: [^\n]+$/)?.[0] ?? "";
  const body = sourceLine ? text.slice(0, text.length - sourceLine.length) : text;
  const sentences = body
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const picked = sentences.slice(0, maxLines);
  const lines = picked.map((s, i) => `${i + 1}. ${s}`);
  return lines.join("\n") + "\n\nWhich step is unclear?" + sourceLine;
}

export const REPEAT_THIRD =
  "Want me to start that for you? Say start — or use Talk to a human and I'll raise a ticket for the team.";

/* ------------------------------------------------------------------ */
/* continuation (fix 5)                                                */
/* ------------------------------------------------------------------ */

const CONTINUATION_WORDS = new Set([
  "next",
  "more",
  "continue",
  "go on",
  "and",
  "then",
]);

export function isContinuationWord(normalized: string): boolean {
  const t = normalized.replace(/[?!.,]+$/, "").trim();
  return CONTINUATION_WORDS.has(t);
}

/* ------------------------------------------------------------------ */
/* offer-following (fix 6)                                             */
/* ------------------------------------------------------------------ */

export type Offer = { label: string; query: string };

let offersCache: Offer[] | null = null;

/** rules/data/offers.yaml — the options offered by the capabilities reply. */
export function loadOffers(): Offer[] {
  if (offersCache) return offersCache;
  const file = path.join(process.cwd(), "src", "server", "assistant", "rules", "data", "offers.yaml");
  offersCache = (parse(readFileSync(file, "utf8")) as Offer[]) ?? [];
  return offersCache;
}

/** Match the user's message against the last offers (exact-ish, first). */
export function matchOffer(
  message: string,
  offers: Offer[],
): Offer | null {
  const m = message.toLowerCase().replace(/[?.!,]+$/, "").trim();
  if (m.length < 3) return null;
  for (const o of offers) {
    const label = o.label.toLowerCase();
    if (m === label) return o;
    if (label.includes(m) && m.length >= 4) return o;
    if (m.includes(label)) return o;
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* style feedback (fix 8)                                              */
/* ------------------------------------------------------------------ */

export type Style = "concise" | "steps" | "simple";

export function pickStyle(text: string): Style {
  const t = text.toLowerCase();
  if (/\b(step by step|step-by-step|steps)\b/.test(t)) return "steps";
  if (/\b(shorter|shorten|brevity|concise)\b/.test(t)) return "concise";
  return "simple"; // "simpler", "natural", "like claude", "better way"
}

/** <= 5 word acknowledgment, casual/formal; never repeats the last reply. */
export function styleAck(casual: boolean, lastAssistant?: string | null): string {
  const casualAcks = ["Got it — switching styles now.", "Yep — adjusting right now.", "Sure — new style coming up."];
  const formalAcks = ["Understood — adjusting now.", "Certainly — changing style now.", "Of course — adjusting now."];
  const pool = casual ? casualAcks : formalAcks;
  // the previous reply may be ack + re-answer — compare on the prefix
  return pool.find((v) => !lastAssistant?.startsWith(v)) ?? pool[0]!;
}

/** Re-answer an existing knowledge answer in the chosen style. */
export function applyStyle(text: string, style: Style): string {
  const sourceMatch = text.match(/\n\nSource: [^\n]+$/);
  const source = sourceMatch ? sourceMatch[0] : "";
  const body = source ? text.slice(0, text.length - source.length) : text;
  const sentences = body
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (sentences.length === 0) return text;

  if (style === "steps") {
    const lines = sentences.slice(0, 5).map((s, i) => `${i + 1}. ${s}`);
    return lines.join("\n") + source;
  }
  if (style === "concise") {
    const keep = sentences.slice(0, 2).join(" ");
    return keep + source;
  }
  // simple: first sentence only, plain
  return sentences[0]! + source;
}

/* ------------------------------------------------------------------ */
/* excluded-topic reply filtering (fix 2)                              */
/* ------------------------------------------------------------------ */

export const EXCLUDED_FALLBACK =
  "I can help with other things — what would you like to know?";

/* ------------------------------------------------------------------ */
/* ui paths (fix 7) — data file loader                                 */
/* ------------------------------------------------------------------ */

export type UiPath = { id: string; label: string; where: string };

let uiPathsCache: UiPath[] | null = null;

export function loadUiPaths(): UiPath[] {
  if (uiPathsCache) return uiPathsCache;
  const file = path.join(process.cwd(), "src", "server", "assistant", "rules", "data", "ui-paths.yaml");
  uiPathsCache = (parse(readFileSync(file, "utf8")) as { paths: UiPath[] }).paths ?? [];
  return uiPathsCache;
}
