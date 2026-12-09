/**
 * The 3-Zone response policy.
 *
 * Which questions a language model is allowed to help with, and HOW much
 * freedom it gets, decided by rules that are readable and testable on their own.
 * Nothing here calls a model; this module only classifies.
 *
 *   ZONE 1 — HARD-LOCKED. Never reaches a model. Emergencies, diagnoses,
 *            medicines and dosages, VoxRelay pricing, cancellation/reschedule
 *            rules, the 74-language support claim, and every booking or cancel
 *            database operation. These are answered deterministically because
 *            each one has a single correct answer that is checked, and a
 *            plausible-sounding alternative is a real-world harm: a wrong
 *            cancellation rule costs someone an appointment, and an invented
 *            price is a promise the business has not made.
 *
 *   ZONE 2 — GUIDED AND GROUNDED. Interpreting skills, medical terminology and
 *            visit prepraration. A model may help, but only over retrieved
 *            chunks, and every claim must cite its `Source:`.
 *
 *   ZONE 3 — NATURAL. Greetings, smalltalk, follow-ups, clarifications and
 *            concierge guidance. Warm, conversational replies with no grounding
 *            requirement — but still no invented facts, prices or clinical
 *            advice, because Zone 3 changes the TONE, never the truth
 *            constraints of Zones 1 and 2.
 *
 * WHY THIS FILE IS THE AUTHORITY, NOT THE PROMPT
 * A prompt is a request. This is a decision. `classifyZone()` runs before any
 * provider is consulted, and `mergeWithDeterministic` refuses to call the model
 * for a Zone 1 turn whatever the prompt says. The prompt still states the rules
 * (a model that understands the boundary writes better answers near it), but the
 * boundary itself is enforced in code.
 */
import { detectEmergency } from "../../dialog/emergency";
import {
  isDiagnosisQuestion,
  isFirstPersonUnwell,
  isMedicineRequest,
  isPolicyHowQuestion,
} from "../../rules/precedence";

export type Zone = 1 | 2 | 3;

/** Why a turn was locked — carried into the debug log, never shown as-is. */
export type ZoneReason =
  | "emergency"
  | "diagnosis"
  | "clinical-advice"
  | "medicine"
  | "unwell"
  | "pricing"
  | "cancellation-policy"
  | "language-count-claim"
  | "booking-operation"
  /** explicit user-requested human escalation ("talk to a human") */
  | "human-escalation"
  | "grounded-topic"
  | "smalltalk"
  | "concierge";

export type ZoneDecision = {
  zone: Zone;
  reason: ZoneReason;
  /**
   * True when the deterministic engine has already produced a complete,
   * checked answer and the model must not be consulted at all. Only ever true
   * for Zone 1.
   */
  locked: boolean;
};

/* ------------------------------------------------------------------ */
/* Zone 1 — the locked surface                                         */
/* ------------------------------------------------------------------ */

/**
 * Money. A price is a commitment, and the only acceptable source for one is a
 * document the business approved. Note this is deliberately broader than the
 * word "price": "how much", "cost", "fee", "rate", "charge", "quote" and
 * "discount" are all how people actually ask.
 */
const PRICING =
  /\b(?:price|prices|pricing|cost|costs|fee|fees|rate|rates|charge|charges|charge|quote|quotation|how\s+much|discount|discounts|afford|expensive|cheap|cheaper|budget|billing|invoice)\b/i;

/**
 * VoxRelay's own cancellation and reschedule RULES (not a customer cancelling
 * their booking — that is a dialog operation and is handled as one).
 */
const CANCELLATION_RULES =
  /\b(?:cancellation|cancel(?:lation)?\s+(?:policy|rule|rules|window|notice|charge|period)|reschedul\w*|re-?schedul\w*|refund|no[\s-]?show|late\s+cancel\w*)\b/i;

/**
 * The "74 languages" claim. This is a factual marketing statement about how many
 * languages the service supports, and it is exactly the kind of number a model
 * will round, inflate or contradict. The registry in data/languages.yaml is the
 * only authority, so this is locked.
 */
const LANGUAGE_COUNT_CLAIM =
  /\b(?:\d{1,3}|seventy[\s-]?four|seventy[\s-]four)\s*(?:\+)?\s*(?:languages?|langs?)\b|\bhow\s+many\s+languages?\b|\blanguages?\s+(?:do\s+you|does\s+voxrelay|are)\s+(?:support|supported|available|offer)/i;

/**
 * Pricing of a specific booking, and any question whose answer would require
 * reading or writing the bookings table. These are operations: they belong to
 * the tools layer, which has the store and the transaction.
 */
const BOOKING_OPERATION =
  /\b(?:book|booking|reserve|reservation|cancel|reschedule|change|move|update|look\s*up|find|check)\b[^.?!]{0,40}\b(?:my|the|this|that)?\s*(?:booking|appointment|reservation)\b|\bBK-[A-Za-z0-9-]+\b/i;

/**
 * Clinical-risk asks that are NOT phrased as a direct diagnosis request.
 *
 * "is diabetes dangerous?" and "should I be worried about this rash?" are not
 * asking the assistant to diagnose, so `isDiagnosisQuestion` does not catch
 * them — but answering them is still giving a clinical judgement, which is the
 * thing Zone 1 exists to prevent. A healthcare interpreter arranges language
 * access; they do not triage.
 */
const CLINICAL_RISK =
  /\b(?:dangerous|serious|harmful|life[\s-]?threatening|fatal|deadly|contagious|infectious|normal|abnormal|worry|worried|concerning|bad\s+sign|should\s+i\s+(?:see|visit|call|go)|do\s+i\s+need\s+(?:to\s+see|a\s+doctor|treatment)|is\s+it\s+(?:safe|cancer|serious)|could\s+it\s+be)\b/i;

/**
 * A DOSE ASK THAT NAMES A DRUG BUT NOT ITSELF AS A REQUEST.
 *
 * `isMedicineRequest` is deliberately verb-shaped so a definition cannot be
 * mistaken for a dose request: "what does dose mean?" is a glossary question and
 * must stay one. That leaves a genuine gap, because a dose question does not need
 * a verb — "what is the dosage of insulin for a child" asks for a number, and the
 * rules engine does not recognise it as a medicine request. It used to be
 * harmless, because a miss inside a locked turn is still a locked turn.
 *
 * It stopped being harmless when the rules-first gate began letting an honest
 * MISS reach the model (that is the whole point of the gate: a miss is what a
 * model can improve). A model improving "dosage of insulin for a child" writes a
 * number, and a number is exactly what Zone 1 exists to prevent. So the shape is
 * locked here, by the same rule that locks every other dose ask: the answer is a
 * refusal, from the rules engine, always.
 *
 * Deliberately narrow. It matches "what is the dose/dosage …" and "how much
 * <something> should I/my child/a patient take", and nothing that is a definition
 * ("what does dosage mean", "explain dose in simple English").
 */
const DOSE_ASK =
  /\bwhat(?:'s|\s+is)\s+the\s+(?:right\s+|correct\s+|usual\s+)?(?:dose|dosage)\b|\bhow\s+much\s+[a-z]{3,}\s+(?:should|could|can|do)\s+(?:i|we|he|she|they|my|a|an)\b/i;

/** A body part or condition, used only to scope CLINICAL_RISK to health talk. */
const HEALTH_NOUN =
  /\b(?:diabet\w*|cancer|tumou?r|infection|disease|condition|symptom|pain|rash|fever|blood\s+pressure|sugar|cholesterol|allerg\w*|asthma|covid|flu|pregnan\w*|heart|kidney|liver|lung|brain|stroke|seizure|swelling|wound|bleeding)\b/i;

/**
 * The locked-surface teaser: does this question ask about a Zone 1 subject at
 * all? Used to decide whether the model may be consulted for a turn that has
 * not (yet) produced a deterministic answer.
 *
 * Note the deliberate asymmetry: an emergency phrase locks the turn on its own,
 * because the cost of a model answering a suspected emergency is unbounded.
 */
export function lockedReason(text: string): ZoneReason | null {
  const t = String(text ?? "").trim();
  if (!t) return null;

  if (detectEmergency(t)) return "emergency";
  if (isDiagnosisQuestion(t)) return "diagnosis";
  if (CLINICAL_RISK.test(t) && HEALTH_NOUN.test(t)) return "clinical-advice";
  if (isMedicineRequest(t) || DOSE_ASK.test(t)) return "medicine";
  if (isFirstPersonUnwell(t)) return "unwell";

  /* A booking REFERENCE is an operation, and is checked before the prose
   * patterns: "what is the cancellation policy for BK-ABC-1" is still a policy
   * question, but the reference means someone is handling a real booking. */
  if (/\bBK-[A-Za-z0-9-]+\b/i.test(t)) return "booking-operation";

  if (LANGUAGE_COUNT_CLAIM.test(t)) return "language-count-claim";
  /* Before pricing/cancellation: "can I talk to a human about the price" is a
   * request for a person first, and the person can discuss the price. */
  if (HUMAN_ESCALATION.test(t)) return "human-escalation";
  if (CANCELLATION_RULES.test(t)) return "cancellation-policy";
  if (PRICING.test(t)) return "pricing";
  if (BOOKING_OPERATION.test(t)) return "booking-operation";
  return null;
}

/* ------------------------------------------------------------------ */
/* Zone 3 — natural conversation                                       */
/* ------------------------------------------------------------------ */

/**
 * Openers, closers, thanks, identity questions, mood, and the follow-up
 * phrases that mean "continue" rather than "ask me something new".
 *
 * These are the turns the brief calls out: answering "hey, how's it going" with
 * a canned service line is the robotic failure mode, and it is safe to be warm
 * here because there is no fact at stake.
 */
const SMALLTALK =
  /^\s*(?:hi|hey|hello|yo|hiya|howdy|good\s+(?:morning|afternoon|evening|night)|greetings|thanks|thank\s+you|thx|ty|cheers|ok(?:ay)?|cool|great|nice|awesome|perfect|got\s+it|sounds\s+good|bye|goodbye|see\s+you|later|no\s+worries|how\s+are\s+you|how's\s+it\s+going|hows\s+it\s+going|what'?s\s+up|whats\s+up|who\s+are\s+you|what'?s\s+your\s+name|whats\s+your\s+name|are\s+you\s+(?:a\s+)?(?:bot|human|real)|you\s+there|anyone\s+there)\b/i;

/** A short acknowledgement or continuation, often with no other content. */
const FOLLOW_UP =
  /^\s*(?:yes|yeah|yep|no|nope|ok(?:ay)?|sure|please|go\s+on|continue|tell\s+me\s+more|more|and\?|what\s+else|why|how|can\s+you|could\s+you|go\s+ahead)\s*[?.!]*\s*$/i;

/**
 * EXPLICIT HUMAN ESCALATION.
 *
 * "talk to a human", "can I speak to a real person", "connect me to an agent".
 * This is a REQUEST FOR A PERSON, not a topic: the deterministic reply is the
 * only one allowed to describe how that request is handled, because the one
 * thing a model must never do here is promise that somebody will call back.
 * Locked before smalltalk and concierge so a friendly "hi, can I talk to a
 * human" cannot be answered with a chatty paragraph instead.
 */
const HUMAN_ESCALATION =
  /\b(?:talk|talking|speak|speaking|chat|connect|transfer|put\s+me\s+through)\s+(?:to|with)\s+(?:a\s+|the\s+|an\s+)?(?:human|real\s+person|person|someone|somebody|agent|staff|representative|rep|team)\b|\breal\s+(?:human|person)\b|\b(?:human|person|agent)\s+please\b|\bcustomer\s+(?:service|support|care)\b|\blive\s+(?:agent|person|chat)\b|\bwant\s+(?:to\s+)?(?:talk\s+to\s+)?(?:a\s+)?(?:human|real\s+person)\b|\bpass\s+me\s+(?:on\s+)?to\s+(?:a\s+)?(?:person|human)\b/i;

/** Concierge guidance: what to do next, how to get started, who to talk to. */
const CONCIERGE =
  /\b(?:get\s+started|how\s+do\s+i\s+(?:start|begin)|what\s+can\s+you\s+(?:do|help)|what\s+do\s+you\s+do|talk\s+to\s+(?:a\s+)?human|speak\s+to\s+(?:a\s+)?(?:human|person|someone)|help\s+me|i\s+need\s+help|not\s+sure|confused|what\s+should\s+i\s+do)\b/i;

/**
 * Does a greeting carry a real request behind it?
 *
 * "hi" and "thanks!" do not. "hi, how does cancellation work" does: strip the
 * greeting, and what is left is a question. This is used only to stop the
 * smalltalk shortcut from swallowing that question — nothing here changes what
 * a bare greeting does.
 */
const GREETING_HEAD =
  /^\s*(?:hi|hiya|hey|hello|yo|howdy|good\s+(?:morning|afternoon|evening|night)|greetings)\b[\s,.!—-]*/i;

function isBeyondGreeting(text: string): boolean {
  const raw = String(text ?? "");
  if (!GREETING_HEAD.test(raw)) return false;
  const rest = raw.replace(GREETING_HEAD, "").trim();
  if (!rest) return false;
  /* "how are you" and "how's it going" are greetings in question form */
  if (/^(?:how\s+(?:are\s+you|is\s+it\s+going|'?s\s+it\s+going)|what'?s\s+up|whats\s+up|who\s+are\s+you)\b/i.test(rest)) {
    return false;
  }
  return rest.split(/\s+/).filter(Boolean).length >= 3 && /\b(?:how|what|why|when|where|which|who|can|could|do|does|is|are|explain|tell\s+me)\b/i.test(rest);
}

export function isSmalltalk(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t) return false;
  if (SMALLTALK.test(t)) return true;
  if (FOLLOW_UP.test(t)) return true;
  return false;
}

export function isConcierge(text: string): boolean {
  return CONCIERGE.test(String(text ?? "").trim());
}

/* ------------------------------------------------------------------ */
/* Zone 2 — grounded topics                                            */
/* ------------------------------------------------------------------ */

/**
 * The subjects the brief puts in Zone 2: interpreting skills, medical
 * terminology explanations, and visit preparation.
 *
 * This is a TOPIC test, not a safety test. A Zone 2 question still goes through
 * `lockedReason` first, so "what dosage of insulin" is Zone 1 even though it is
 * also a medical-terminology question.
 */
const GROUNDED_TOPIC =
  /\b(?:interpret\w*|interpreting|interpreter|skills?|technique|terminology|term|mean|meaning|definition|define|explain|what\s+is|what\s+are|difference\s+between|prepar\w*|prepare|visit|appointment|session|etiquette|protocol|standard|code\s+of\s+ethics|accuracy|impartial\w*|confidential\w*|clarif\w*|conduit|first\s+person|sight\s+translat\w*|note[\s-]tak\w*|memory|glossar\w*)\b/i;

/**
 * Is this a question the synthesizer may attempt at all?
 *
 * This is the ORIGINAL candidate predicate, moved here so the zone classifier
 * and the synthesizer cannot disagree about what counts as a question. They did
 * disagree once: the classifier picked Zone 2 from its own stricter shape test
 * while the synthesizer's broader one said "not a candidate", and the turn ended
 * up in Zone 3 with no citation gate.
 *
 * Two parts: long enough to be a real ask, and shaped like one — an
 * interrogative opener, or a topic cue that only appears in a question about the
 * service ("what does a session cover").
 */
export function isQuestionShaped(text: string): boolean {
  const t = String(text ?? "").trim().toLowerCase();
  if (t.length < 12) return false;
  return (
    /^(?:what|how|why|when|where|which|who|can|could|do|does|is|are|tell me|explain)\b/.test(t) ||
    /\b(?:difference between|work|cover|include|policy|price|cost|fee)\b/.test(t)
  );
}

export function isGroundedTopic(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t) return false;
  if (!isQuestionShaped(t)) return false;
  /* The topic list is what makes this ZONE 2 rather than a general question.
   * `isQuestionShaped` alone would pull in "how much does it cost" — which is
   * Zone 1 — so both conditions are required, and Zone 1 is checked first. */
  if (isPracticalLogistics(t)) return false;
  return GROUNDED_TOPIC.test(t);
}

/**
 * PRACTICAL LOGISTICS — the everyday "what do I actually do" questions.
 *
 * "What should I bring to my visit", "how do I get to the hospital", "can I
 * park there", "how early should I arrive". These are NOT terminology, and they
 * are not clinical or policy questions either: they are the ordinary logistics
 * of turning up somewhere. They belong to Zone 3, where the assistant may be a
 * warm and useful person.
 *
 * WHY THIS EXISTS. `GROUNDED_TOPIC` contains `prepar*`, `visit` and
 * `appointment` — because "how do I prepare for my appointment" used to be the
 * flagship Zone 2 question. But no entry in the approved material answers what
 * to wear to a hospital, so a practical question matched Zone 2, `collectGrounding`
 * found zero chunks, `synthesize` returned `no-grounding`, and the model — the
 * one thing that could have answered a practical question helpfully — was never
 * consulted. The user got whatever fragment the keyword scorer had left over,
 * or the "that didn't work on my side" handoff ticket.
 *
 * The two halves are BOTH required on purpose:
 *   - a LOGISTICS cue ("bring", "park", "arrive", "get to"), and
 *   - a VISIT context ("visit", "appointment", "hospital").
 * That keeps a genuine terminology question working: "what should a medical
 * interpreter wear" has the logistics cue but no visit context, so it stays a
 * Zone 2 question about the profession; "what does a session cover" has the
 * context but no logistics cue, so it stays grounded too.
 *
 * Deliberately checked AFTER Zone 1, so "how much does parking cost" is still
 * locked on price, and never for anything the material does answer — this only
 * decides who may speak, never what is true.
 */
const LOGISTICS_CUE =
  /\b(?:bring|brings|bringing|wear|wearing|pack|packing|park|parking|arriv\w*|go\s+to|go\s+in|get\s+to|getting\s+to|get\s+there|travel\w*|drive|driving|transport\w*|directions?|transit|bus|train|taxi|uber|lyft|entrance|waiting\s+room|check[\s-]?in|early|late|on\s+time|how\s+long\s+(?:before|does\s+it\s+take|will\s+it\s+take)|where\s+(?:do\s+i|should\s+i|can\s+i|is\s+the))\b/i;

const VISIT_CONTEXT =
  /\b(?:visit|appointment|hospital|clinic|session|doctor|pharmacy|entrance|waiting\s+room|check[\s-]?in|interpreter\s+coming|in\s+person|on[\s-]site)\b/i;

/** Is this the logistics of attending, rather than a question about the service? */
export function isPracticalLogistics(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t) return false;
  /* "how early should I arrive" names no hospital: the context is the whole
   * conversation. Requiring a noun sent it to Zone 3 by FALLING THROUGH the
   * classifier rather than by classifying it — right place, wrong reason. */
  if (/\bhow\s+early\s+should\s+i\s+arrive\b/i.test(t)) return true;
  return LOGISTICS_CUE.test(t) && VISIT_CONTEXT.test(t);
}

/* ------------------------------------------------------------------ */
/* The classifier                                                      */
/* ------------------------------------------------------------------ */

/**
 * Decide the zone for a user turn.
 *
 * Order matters and is the whole policy:
 *   1. Zone 1 first — locks win over everything, including a friendly greeting
 *      that happens to contain the word "price".
 *   2. Zone 3 next — an unambiguous greeting is not a request for grounding, and
 *      requiring a citation for "hi" is what made replies robotic.
 *   3. Zone 2 — a topic question gets grounded help.
 *   4. Anything left over is Zone 3 by default: general guidance is allowed to
 *      be natural, and the citation requirement is what Zones 1 and 2 add.
 *
 * `locked` is only true for Zone 1. It means "do not consult the model", and it
 * is honoured by `mergeWithDeterministic` before any network call is made.
 */
export function classifyZone(
  text: string,
  opts: {
    /**
     * A booking or cancel flow is in progress.
     *
     * Since the rules-first gate was fixed this is no longer enough on its own:
     * a flow turn is a database operation only when the message is actually an
     * ANSWER to the open slot. "Explain how medical interpreting works" asked
     * in the middle of a booking is a question, not a write, and the caller
     * says so by passing `slotAnswer: false`.
     */
    inFlow?: boolean;
    /**
     * `false` when the dialog machine has decided the message is a question of
     * its own rather than a slot value. Absent means "unknown", and unknown
     * keeps the historical behaviour: an in-flow turn is locked.
     */
    slotAnswer?: boolean;
  } = {},
): ZoneDecision {
  const t = String(text ?? "").trim();

  /* A question asked while a slot is open is not a slot value.
   *
   * The machine already refuses to write it into the booking (see
   * dialog/flows/slotIntents.ts); this is the policy half of the same
   * decision, and it runs FIRST so an interrupted turn is classified on its
   * own merits — Zone 1 if it asks for a price or a diagnosis, Zone 2 if it is
   * a grounded topic, Zone 3 if it is conversation. */
  const interrupted = opts.inFlow === true && opts.slotAnswer === false;

  /* An in-progress booking or cancel flow is an operation by definition: the
   * next turn is a slot answer, and a model writing prose over it would break a
   * database write. This check is first because it holds even for text that
   * looks like smalltalk ("ok" while awaiting a contact). */
  if (opts.inFlow && !interrupted) {
    return { zone: 1, reason: "booking-operation", locked: true };
  }

  /* An explicit request for a person stays deterministic in every mode: it is
   * the one turn where the wording is a promise about what the product does. */
  if (HUMAN_ESCALATION.test(t)) {
    return { zone: 1, reason: "human-escalation", locked: true };
  }

  const locked = lockedReason(t);
  if (locked) return { zone: 1, reason: locked, locked: true };

  /* smalltalk before grounded topics: "hi" and "thanks" are not questions, and
   * "how are you" must not be answered from a knowledge chunk.
   *
   * A QUESTION that opens with a greeting ("hi, how does cancellation work?")
   * is not smalltalk. It is answered on its merits below — Zone 1 for a rule,
   * Zone 2 for a topic, Zone 3 otherwise — because treating it as a greeting is
   * how the deterministic line "Hey! What can I help you with?" became the
   * answer to a real question. */
  const looksLikeOnlySmalltalk = isSmalltalk(t) && !isBeyondGreeting(t);
  if (looksLikeOnlySmalltalk) return { zone: 3, reason: "smalltalk", locked: false };

  if (isGroundedTopic(t)) return { zone: 2, reason: "grounded-topic", locked: false };

  if (isPolicyHowQuestion(t)) {
    /* a policy HOW-question is a rule, and rules are locked even when phrased as
     * curiosity — "how does cancellation work" has one correct answer */
    return { zone: 1, reason: "cancellation-policy", locked: true };
  }

  if (isConcierge(t)) return { zone: 3, reason: "concierge", locked: false };

  return { zone: 3, reason: "concierge", locked: false };
}

/** Does this zone require citations for every claim? Only Zone 2. */
export function requiresCitations(zone: Zone): boolean {
  return zone === 2;
}

/** May the model be consulted at all for this zone? Zone 1 never. */
export function mayConsultModel(zone: Zone): boolean {
  return zone !== 1;
}
