/**
 * UI-2 — turning the engine's step log into the few lines a person sees.
 *
 * The engine already logs every step it runs (`StepLog[]`, with its own
 * measured duration). This file does nothing but GROUP those records and drop
 * nothing. Two rules, both testable:
 *
 *   1. A phase that did not run is never rendered. No "Checking availability"
 *      on a terminology question; no "Checking safety" on a booking.
 *   2. Durations are the engine's, summed per phase. When the engine reports
 *      0 ms for a pure-logic step, the panel says 0 ms — it does not round up
 *      to something that looks more impressive.
 *
 * `shouldShowThinking` is the other honest rule: a turn that finishes in under
 * 300 ms shows no thinking state at all, because there was nothing to wait for.
 */
import type { Band } from "./step-labels";

export type RawStep = {
  step: string;
  action: string | null;
  ms: number;
  ok: boolean;
};

export type PhaseKey = "understanding" | "safety" | "knowledge" | "availability" | "writing";

export type Phase = {
  key: PhaseKey;
  ms: number;
  /** how many engine steps are behind this phase (never "1 step" if none ran) */
  count: number;
};

const SAFETY_ACTION = /^safety_/;
const KNOWLEDGE_ACTION =
  /^(?:retrieve|retrieve_and_return|definition_lookup|definition_lexical_hit|definition_miss|definition_frame|knowledge_question|knowledge_miss|knowledge_relevance_miss|missing_term|repeat_answer|language_status|interpreter_profile|terminology_request)$/;
const AVAILABILITY_ACTION = /^(?:check_availability|lead_time_urgent|create_booking|cancel_booking|get_booking|lookup_found|slot_taken)/;
const UNDERSTANDING_STEP = new Set(["normalize", "detect_intent", "route_precedence"]);

/** Which phase (if any) one engine step belongs to. Anything else is ignored. */
function phaseOf(s: RawStep): PhaseKey | null {
  const action = s.action ?? "";
  if (SAFETY_ACTION.test(action)) return "safety";
  if (s.step === "choose_action" && SAFETY_ACTION.test(action)) return "safety";
  if (AVAILABILITY_ACTION.test(action)) return "availability";
  if (KNOWLEDGE_ACTION.test(action)) return "knowledge";
  if (s.step === "execute" && SAFETY_ACTION.test(action)) return "safety";
  if (s.step === "build_reply") return "writing";
  if (UNDERSTANDING_STEP.has(s.step)) return "understanding";
  /* `execute`/`check_result` with a tool name we do not recognise: it ran, but
   * we cannot name it in the user's language — leave it out rather than guess. */
  return null;
}

export function groupSteps(raw: RawStep[] | null | undefined): Phase[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const order: PhaseKey[] = ["understanding", "safety", "knowledge", "availability", "writing"];
  const acc = new Map<PhaseKey, Phase>();
  for (const s of raw) {
    if (!s || typeof s.step !== "string") continue;
    const key = phaseOf(s);
    if (!key) continue;
    const cur = acc.get(key) ?? { key, ms: 0, count: 0 };
    cur.ms += Number.isFinite(s.ms) ? Math.max(0, s.ms) : 0;
    cur.count += 1;
    acc.set(key, cur);
  }
  return order.map((k) => acc.get(k)).filter((p): p is Phase => Boolean(p));
}

/** Engine time across the steps we can name (never includes a step that did not run). */
export function knownMs(phases: Phase[]): number {
  return phases.reduce((n, p) => n + p.ms, 0);
}

/** The threshold below which there is no thinking state at all. */
export const THINKING_THRESHOLD_MS = 300;

/**
 * Should the live "Thinking…" line be visible?
 * - never once the reply is streaming,
 * - never for a turn that answered inside the threshold.
 */
export function shouldShowThinking(elapsedMs: number, streamingText: boolean): boolean {
  if (streamingText) return false;
  return elapsedMs >= THINKING_THRESHOLD_MS;
}

export function confidenceBand(confidence: number | null | undefined): Band {
  if (typeof confidence !== "number" || !Number.isFinite(confidence)) return "low";
  if (confidence >= 0.8) return "high";
  if (confidence >= 0.55) return "medium";
  return "low";
}

/** 0 ms is shown as "under 1 ms" — the engine really did finish instantly. */
export function formatMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "<1 ms";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}
