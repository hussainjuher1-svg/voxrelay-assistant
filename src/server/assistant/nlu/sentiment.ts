/**
 * Phase 4, task 5: lexicon-based sentiment — frustration, urgency and
 * politeness. No ML, no API. Used to adjust reply tone and to trigger an
 * earlier human handoff (Phase 4B formalizes this as mood tracking).
 */
import { normalize } from "../rules/normalize";
import { loadComplaintLexicon } from "../rules/load";

export type Sentiment = {
  /** 0..n — frustration cues found */
  frustration: number;
  /** 0..n — urgency cues found */
  urgency: number;
  /** 0..n — politeness cues found */
  politeness: number;
  /** message is mostly ALL CAPS (shouting) */
  allCaps: boolean;
  /** strong enough to adjust tone / lower the handoff threshold */
  strong: boolean;
};

/** Frustration phrases beyond the complaint lexicon (whole normalized phrases). */
const FRUSTRATION_PHRASES = [
  "not working",
  "doesnt work",
  "doesn t work",
  "wont work",
  "useless",
  "waste of time",
  "keeps failing",
  "still broken",
  "so broken",
  "nothing works",
  "not helpful",
  "very bad",
  "worst ever",
  "hate this",
  "hate it",
];

const URGENCY_WORDS = [
  "urgent",
  "asap",
  "emergency",
  "immediately",
  "hurry",
  "quickly",
  "right away",
  "priority",
];

const POLITENESS_WORDS = [
  "please",
  "thanks",
  "thank",
  "sorry",
  "appreciate",
  "kindly",
  "grateful",
];

/**
 * Analyze a raw user message. Frustration counts complaint-lexicon words,
 * frustration phrases, repeated punctuation (!!! / ???) and ALL-CAPS
 * shouting; `strong` means tone/handoff should react.
 */
export function analyzeSentiment(raw: string): Sentiment {
  const normalized = normalize(raw);
  const tokens = normalized ? normalized.split(" ") : [];
  const lower = normalized;

  let frustration = 0;

  // complaint lexicon words/phrases
  const lex = loadComplaintLexicon();
  for (const w of lex.words) if (tokens.includes(w)) frustration += 1;
  for (const p of lex.phrases) {
    const np = normalize(p);
    if (np && lower.includes(np)) frustration += 1;
  }
  for (const p of FRUSTRATION_PHRASES) {
    if (lower.includes(p)) frustration += 1;
  }

  // repeated punctuation: "!!!", "???", "?!"
  if (/([!?])\1{1,}/.test(raw)) frustration += 1;

  // ALL CAPS shouting: >= 4 letters and most letters capitalized
  const letters = raw.replace(/[^A-Za-z]/g, "");
  const caps = raw.replace(/[^A-Z]/g, "");
  const allCaps = letters.length >= 4 && caps.length / letters.length >= 0.7;
  if (allCaps) frustration += 1;

  const urgency = URGENCY_WORDS.filter((w) => tokens.includes(w)).length;
  const politeness = POLITENESS_WORDS.filter((w) => tokens.includes(w)).length;

  const strong = frustration >= 2;
  return { frustration, urgency, politeness, allCaps, strong };
}
