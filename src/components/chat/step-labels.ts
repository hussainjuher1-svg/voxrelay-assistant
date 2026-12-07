/**
 * UI-2 — the words the "live steps" line uses.
 *
 * Data only: no logic, no side effects, so it can be reviewed and translated
 * without touching the component. Three tones, picked from the tone the reply
 * itself was written in (`tone` in the steps event, from the dialog engine).
 *
 * Bengali: the labels are NOT here yet on purpose. R4 ships reviewed
 * translations, and a machine-translated status line above a medical reply is
 * exactly the kind of thing that should not be guessed at. Until then the
 * English label is used with `lang="en"` so a screen reader does not try to
 * pronounce English with a Bengali voice. The structure is ready:
 *
 *   export const BN_LABELS: Partial<Record<PhaseKey, string>> = { … }   // R4
 */

export type Tone = "casual" | "neutral" | "formal";

/** The five phases a person recognises. A phase appears only if it ran. */
export type PhaseKey = "understanding" | "safety" | "knowledge" | "availability" | "writing";

type Labels = Record<PhaseKey, string>;

export const STEP_LABELS: Record<Tone, Labels> = {
  casual: {
    understanding: "Reading your message",
    safety: "Checking it's safe to answer",
    knowledge: "Checking that for you",
    availability: "Looking at the calendar",
    writing: "Writing the reply",
  },
  neutral: {
    understanding: "Understanding the question",
    safety: "Checking safety",
    knowledge: "Looking this up",
    availability: "Checking availability",
    writing: "Writing the reply",
  },
  formal: {
    understanding: "Reviewing your request",
    safety: "Reviewing safety policy",
    knowledge: "Consulting the knowledge base",
    availability: "Confirming availability",
    writing: "Composing the response",
  },
};

/** The live line while the turn is still running. */
export const THINKING_LABEL: Record<Tone, string> = {
  casual: "One sec…",
  neutral: "Thinking…",
  formal: "Working on your request…",
};

/**
 * R7 A6: one panel title everywhere. The tone used to rename the same panel
 * three ways ("How I answered", "What I did for this one", "How this answer was
 * produced"), so a person who switched tone met a different button for the same
 * record — and any doc or test that named one of them was wrong for two thirds
 * of the UI. `PANEL_TITLE` is the only name now; the maps stay because call
 * sites index them by tone.
 */
export const PANEL_TITLE = "How I answered";

export const TRACE_LABEL: Record<Tone, string> = {
  casual: PANEL_TITLE,
  neutral: PANEL_TITLE,
  formal: PANEL_TITLE,
};

export const TRACE_TITLE: Record<Tone, string> = {
  casual: PANEL_TITLE,
  neutral: PANEL_TITLE,
  formal: PANEL_TITLE,
};

export const DETAILS_LABEL = {
  intent: "Understood as",
  confidence: "Confidence",
  entry: "Answer from",
  tone: "Tone",
  steps: "Steps",
  total: "Engine time",
} as const;

/** Bands, not raw floats: "0.86" means nothing to a person. */
export type Band = "high" | "medium" | "low";

export const BAND_LABEL: Record<Band, string> = {
  high: "high",
  medium: "medium",
  low: "low",
};

/** Plain-language glosses for the internal intent names we are willing to show. */
export const INTENT_LABEL: Record<string, string> = {
  booking_request: "a booking request",
  cancel_request: "a cancellation",
  knowledge_question: "a question about the service",
  definition: "a terminology question",
  emergency: "an emergency",
  medicine_question: "a question about medicine",
  user_unwell: "feeling unwell",
  human_request: "a request for a person",
  meta_style: "a request to change the reply",
  smalltalk: "small talk",
  complaint: "a complaint",
  insult_frustration: "frustration",
  greeting: "a greeting",
  thanks: "thanks",
  capabilities: "a question about what I can do",
  name_question: "a question about me",
  bot_identity: "a question about me",
  affirmative: "a yes",
  negative: "a no",
  unknown: "not matched by the intent rules",
};

export function intentLabel(intent: string | null | undefined): string {
  if (!intent) return "not recorded";
  return INTENT_LABEL[intent] ?? intent.replace(/_/g, " ");
}
