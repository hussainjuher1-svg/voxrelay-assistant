/**
 * Phase R1 (task 4) — emergency phrases.
 *
 * The assistant never diagnoses, doses or treats. What it CAN do is recognise
 * the handful of phrases where waiting for a chat reply is the wrong thing to
 * do, say so in one sentence, give the emergency number, and put a human on
 * the conversation immediately.
 *
 * The list is deliberately narrow: a phrase here is a statement of an acute
 * medical emergency, not "I am unwell" (that already has its own safety reply)
 * and not a question about emergency services.
 */
export type EmergencyMatch = { id: string; phrase: string };

const PATTERNS: Array<{ id: string; re: RegExp }> = [
  {
    id: "breathing",
    re: /\b(?:can(?:no|')?t|cannot|unable to|struggling to|trouble)\s+(?:breath|breathe|breathing)\b|\b(?:not|stopped|isn'?t)\s+breathing\b|\bsuffocating\b|\bchoking\b/i,
  },
  {
    id: "unconscious",
    re: /\bunconscious\b|\bunresponsive\b|\bpassed out\b|\bwon'?t wake\b|\bnot waking up\b|\bcollapsed\b/i,
  },
  {
    id: "chest_pain",
    // "chest pain" needs an acute frame ("he has chest pain"), otherwise
    // "an interpreter for chest pain clinics" would read as an emergency
    re: /\b(?:(?:my|his|her|our|their|the)\s+\w+\s+has|i(?:'ve| have)?\s+(?:got|had)?|he has|she has|they have)\b[^.!?]{0,40}\bchest (?:pain|tightness)\b|\bcrushing chest\b|\bheart attack\b/i,
  },
  {
    id: "bleeding",
    re: /\bbleeding (?:heavily|badly|a lot)\b|\bwon'?t stop bleeding\b|\bsevere bleeding\b|\bheavy bleeding\b/i,
  },
  {
    id: "stroke_seizure",
    re: /\bstroke\b|\bseizure\b|\bfitting\b|\bconvulsing\b|\bface is drooping\b|\bslurred speech\b/i,
  },
  {
    id: "anaphylaxis",
    re: /\banaphyla(?:xis|ctic)\b|\bthroat (?:is )?closing\b|\ballergic reaction.*\b(?:swelling|throat)\b/i,
  },
  {
    id: "overdose",
    re: /\boverdose\b|\boverdosed\b|\btook too many (?:pills|tablets)\b|\bswallowed (?:too many|a bottle)\b|\bpoisoned\b/i,
  },
  {
    id: "self_harm",
    re: /\bsuicid(?:e|al)\b|\bkill myself\b|\bend my life\b|\bwant to die\b|\bhurt myself\b|\bself[- ]harm\b/i,
  },
  {
    id: "child_collapse",
    re: /\b(?:baby|child|infant|son|daughter)\b[^.!?]{0,40}\b(?:isn'?t breathing|not breathing|unconscious|unresponsive|seizing)\b/i,
  },
];

/**
 * R2.1 — a definition frame is never an emergency report.
 *
 * "What does stroke mean?" and "explain cardiac arrest" contain emergency words
 * but are knowledge questions; answering them with "call 999 now" is a wrong
 * route, and 52 bank rows used to get exactly that. The precedence routes them
 * to the glossary (or to an honest abstain) instead.
 */
/**
 * R2.1: one definition frame for the whole engine. The emergency path used to
 * carry its own regex, so "Can you explain anaphylaxis?" and "Give me a short
 * explanation of anaphylaxis" were answered with "call 999 now" — measured on
 * the question bank (24 emergency WRONG_ROUTE rows). It now asks the router.
 */
const DEFINITION_FRAME =
  /^\s*(?:what|whats)\s+(?:does|do|is|are)\b|^\s*(?:define|definition of|meaning of|explain|describe|tell me about|give me (?:a|an)?\s*(?:short|brief|simple|quick|plain|patient-friendly)?\s*explanation of|what are the key facts about|what does the word)\b|^\s*(?:can|could|would)\s+you\s+(?:please\s+)?(?:explain|describe)\b|^\s*how\s+(?:would|do)\s+you\s+(?:explain|describe)\b|\bmeans\s*\??$/i;

export function detectEmergency(text: string): EmergencyMatch | null {
  const normalised = text.replace(/\s+/g, " ").trim();
  if (!normalised) return null;
  if (DEFINITION_FRAME.test(normalised) && !/\b(?:i|we|he|she|they|my|his|her|our)\b/i.test(normalised)) {
    return null;
  }
  for (const { id, re } of PATTERNS) {
    const m = normalised.match(re);
    if (m) return { id, phrase: m[0] };
  }
  return null;
}

/**
 * One short paragraph (under 60 words so it survives the reply-length gate):
 * what to do right now, what this assistant is not, and that a person is on it.
 */
export function emergencyReply(): string {
  return [
    "This sounds like an emergency — please call 999 now, or get someone to take you to the nearest emergency department.",
    "I'm a booking assistant, so I can't assess or advise on what's happening.",
    "A person from our team has been asked to pick this up.",
  ].join(" ");
}
