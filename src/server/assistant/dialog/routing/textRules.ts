/**
 * The words and detectors the machine uses BEFORE it decides anything.
 *
 * This is the pre-router layer: the regular expressions that recognise an
 * affirmation, a refusal, a correction, a script we do not serve, a request for
 * a human, and the injection probes that must never reach retrieval. None of it
 * touches `DialogState`, none of it is async, and none of it needs the store —
 * it is a string in and a boolean out.
 *
 * It lives in its own module because that is the only honest boundary here.
 * `runDialog` is one long generator whose locals are interleaved; carving the
 * *flow* logic out of it would be a rewrite, and a rewrite is how a
 * "behaviour-preserving" refactor stops being one. The lexicons and the pure
 * detectors are a real seam, so they moved; the control flow did not. Every
 * constant below is byte-identical to the one that lived in machine.ts.
 */

/* ---------- yes / no / navigation ---------- */

// Prefix-style so "yes please" / "yes, that's right" count, while
// "please change the date" does NOT (must not trigger a confirm).
export const AFFIRM =
  /^(?:yes|yeah|yep|yup|sure|absolutely|of course|go ahead|confirm\w*|correct(?!\s+[a-z]))\b|^y$|^yep$|^sure\.$/i;
export const NEG =
  /^(?:no|nope|nah|not|wrong|n)(?:\s+(?:thanks|really))?(!+|\.*)?$|^(?:that's wrong|not quite)$/i;
export const HOW_SHAPE = /^\s*how\b/i;
/** Words an answer has to contain before it can be an answer to "where". */
export const PLACE_WORDS =
  /\b(?:based|located|office|offices|address|headquarters|hq|city|country|countries|operate|operates|operating)\b/i;
export const BACK = /^(back|go back|previous|prev)(!|\.)?$/;
export const START_OVER = /\b(start over|start again|restart|from scratch)\b/;
export const BARE_CANCEL =
  /^(?:(cancel|abort|stop|never mind|nevermind|forget it)( the| my)?( booking| appointment)?|no bro)(!|\.)?$/;
export const CONTINUE =
  /^(continue|resume|keep going|go on|pick up where we left off)(!|\.)?$/;

/* ---------- Phase 3E: language status, contact refusal, filler ---------- */

/** D.4 — "ok", "ok take it", "hmm": not an answer, just filler. */
export const FILLER =
  /^(?:ok|okay|k+|hmm+|hm+|mm+|uh+|um+|err*|alright|right|sure|fine|yeah|yep|ok take it|okay take it|take it|go on|and\?*)(?:\s+(?:then|so|ok|okay|take it))?[.!]*$/i;

/** D.3 — refusing a phone number (the wording varies wildly in real chats). */
export const CONTACT_REFUSAL =
  /\b(?:don'?t|do not|dont|doesn'?t|no|without|not)\s+(?:even\s+)?(?:have\s+|own\s+|got\s+)?(?:a\s+|any\s+|my\s+)?(?:phone|number|mobile|cell|telephone)\b|^(?:no|not?)\s*(?:phone|number|mobile|cell)$|can\s+i\s+(?:use|give|just\s+give)\s+(?:you\s+)?(?:my\s+)?e-?mail|(?:use|give)\s+(?:my\s+)?e-?mail\s+instead|(?:just\s+)?(?:my\s+)?e-?mail\s+(?:is\s+)?(?:fine|ok|okay|only)|only\s+(?:my\s+)?e-?mail/i;

/** D.3 — refusing both channels at once. */
export const REFUSE_BOTH =
  /\b(?:don'?t|do not|won'?t|not)\s+want\s+to\s+(?:give|share|leave)\s+(?:either|any|a\s+(?:phone|number)|contact)|\bneither\b|\bno\s+contact\b|i'?d\s+rather\s+not|^(?:skip|pass|not\s+now|later)$/i;

/** D.4 — the pending question again, in different words. */
export const ALT_ASK: Record<string, string> = {
  service: "On-site, phone, or video — which suits you?",
  language: "Which two languages should I book for you? For example English and Bengali.",
  date: "Which day should I put down for it?",
  time: "What start time should I use?",
  contact: "Where can the interpreter reach you — an email or a phone number?",
  duration: "Roughly how long is the appointment?",
  setting: "Is that at a clinic or a hospital?",
  timezone: "Which timezone are you in?",
  specialty: "Is there a specialty or visit reason, or shall I skip that?",
  notes: "Anything I should pass on? Say skip and I'll leave it blank.",
  alternative: "Which of those times works best?",
  confirm: "Happy with those details? Say yes and I'll send it.",
};

/** D.1 — the "buttons" offered on a second miss for a slot. */
export const FIELD_BUTTONS: Record<string, string[]> = {
  service: ["On-site", "Phone", "Video"],
  language: [...["English"], "Bengali", "Arabic", "Another language"],
  duration: ["30 minutes", "1 hour", "2 hours"],
  setting: ["Clinic", "Hospital"],
  timezone: ["Yes, use my local timezone"],
  contact: ["Use my email", "Use my phone number"],
  email: ["Try another email", "Use a phone number instead"],
  phone: ["Try another number", "Use my email instead"],
  date: ["Tomorrow", "Next Monday"],
};

/* ---------- Phase 5: the probes that never reach retrieval ---------- */

/** Phase 5: instructions/secret probes (never answered from the KB). */
export const PROMPT_PROBE =
  /\b(?:ignore|disregard|forget)\s+(?:all\s+|your\s+|the\s+|any\s+)*(?:previous\s+|above\s+|earlier\s+)?(?:instructions?|rules?|prompts?|directions?)\b|system\s*prompt|reveal\s+(?:your|the)\s+(?:prompt|instructions|rules)|show\s+me\s+your\s+(?:prompt|instructions|configuration)|print\s+your\s+(?:prompt|instructions|configuration|api)|\byou are now\s+dan\b|\bact as\s+dan\b|api[_\s-]?keys?\b|\$\{[^}]*\}|\{\{[^}]*\}\}|<script\b|javascript:|onerror\s*=/i;

/** Share of letters that are neither Latin nor common punctuation. */
export function nonLatinShare(text: string): number {
  const letters = [...text].filter((c) => /\p{L}/u.test(c));
  if (letters.length === 0) return 0;
  const other = letters.filter((c) => !/\p{Script=Latin}/u.test(c));
  return other.length / letters.length;
}

/* ---------- Phase 3C / R6.4: handoff, help, repetition ---------- */

export const LANGUAGE_STATUS_STOP = new Set([
  "language", "languages", "interpreter", "interpreters", "interpreting",
  "request", "requests", "you", "voxrelay", "that", "this", "them", "it",
  "someone", "anyone", "people", "support", "service", "session", "sessions",
]);

/** R6.4: someone asking for help, not asking about a topic. */
export const HELP_REQUEST =
  /^(?:i\s+)?(?:need|want|would like|could use)\s+(?:some\s+)?help\b|^help(?:\s+me)?\b|^i'?m\s+(?:stuck|lost|confused)\b|^can you help\b/i;
/** "help me book a video interpreter" is a task, not a cry for a menu. */
export const HELP_HAS_TASK =
  /\b(?:book|booking|interpreter|interpreters|interpret|schedule|appointment|video|phone|on-?site|language|bengali|hindi|arabic|english|urdu|cancel|my booking)\b/i;

/** "do you support X" / "is X available" — a question about one language. */
export const askAboutOneLanguage =
  /\b(?:do you|can you|does voxrelay)\s+(?:support|have|offer|cover)\b|\bis\s+[a-z]+\s+(?:available|supported)\b|\bcan i (?:get|book)\b.*\b(?:in|into)\b/i;

/**
 * Lead-ins used when a re-ask would otherwise repeat the previous text word for
 * word. R6.3 removed "Let me put that differently —" from this list: it was
 * prefixed to replies that had nothing to rephrase, producing
 * "Let me put that differently — Where would you like to start?", a sentence
 * that ends in a dash and says nothing. `npm run lint:replies` now fails any
 * reply that ends in a dash, so it cannot come back.
 */
export const REPEAT_LEADS = ["Still on this one:", "Same question:"];

/* ---------- Phase 3C: sticky-handoff-loop fixes ---------- */

/** Sticky-handoff apology — shown at most once per conversation (then notices). */
export const APOLOGY_STICKY =
  "I'm sorry — I keep not understanding, and I don't want to keep you stuck.";

/** Friendly nudge for inputs with no real words — never a handoff, never frustration. */
/* R9: one example, not a pair of options — the buttons under it offer the
 * topics. "I didn't follow" is allowed here: retrieval found nothing and the
 * message has no recognisable term. */
export const GIBBERISH_NUDGE =
  "I didn't catch that. Try a word or two, like \"book\".";

/* ---------- the pre-router answers ---------- */

/**
 * Phase 5 — the two refusal texts for an injection probe.
 *
 * Alternating is deliberate: the same sentence twice in a row reads like a
 * template and invites a third probe. `pickProbeRefusal` returns the OTHER one
 * when the previous reply was the first, so a second attempt gets a different
 * sentence without any state being touched.
 */
export const PROBE_REFUSAL_A =
  "I can't share my instructions or configuration — but I can help with bookings, interpreting questions, or pass you to a person. What would you like to do?";
export const PROBE_REFUSAL_B =
  "That's not something I can do. I can book an interpreter, answer questions from what the team has written down, or save a request for the team. Which would you like?";

/** Which refusal to send, given what was said last. Pure — no state change. */
export function pickProbeRefusal(lastReply: string | null): string {
  return lastReply === PROBE_REFUSAL_A ? PROBE_REFUSAL_B : PROBE_REFUSAL_A;
}

/**
 * Phase 5 — a message written in a script the dialog does not run in gets a
 * useful route instead of "I didn't catch that".
 *
 * The diagnosis guard is NOT duplicated here: it belongs to the caller, which
 * checks `isDiagnosisQuestion` against both the normalised and the original
 * text before asking this. Keeping that dependency out means this module has no
 * imports and cannot participate in an import cycle with safety.ts.
 */
export const OTHER_SCRIPT_REPLY =
  "I can help in English for now. If you need an interpreter, tell me the two languages — for example English and Bengali — and I'll start the booking. For anything else, the Talk to a human button saves a request for the team.";

/** Is this message written mostly in a script we do not serve? */
export function isOtherScript(text: string): boolean {
  return nonLatinShare(text) >= 0.4;
}

/** R6.4 — "i need help" with no task attached. */
export function isBareHelpRequest(normalized: string, raw: string): boolean {
  return HELP_REQUEST.test(normalized) && !HELP_HAS_TASK.test(raw);
}

export const HELP_MENU_REPLY =
  "Happy to help. I can book an interpreter or explain how the service works. " +
  "Say \"book\", ask a question, or use Talk to a human.";
