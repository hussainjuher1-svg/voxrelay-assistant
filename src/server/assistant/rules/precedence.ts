/**
 * Phase R2 — one fixed precedence for the router.
 *
 * Before this file the order in which answers were chosen depended on which
 * rule happened to score highest in the YAML keyword scorer. Consequences seen
 * in the 8,929-row question bank:
 *
 *   "What does fever mean?"            -> user_unwell  (safety answer to a definition)
 *   "What does side effect mean?"      -> medicine_question
 *   "Explain hypertension in simple English." -> meta_style ("adjusting now")
 *   "What does symptom vs diagnosis mean?"    -> an unrelated symptom list
 *
 * The order below is fixed and does not depend on scores:
 *
 *   1 emergency        -> say call the emergency number, file one high-priority ticket
 *   2 medicine request -> dose / should I take / stop / how much / can I take
 *   3 pending slot     -> the dialog is waiting for one field and the message fills it
 *   4 command          -> cancel, start over, human, repeat
 *   5 definition       -> what does X mean / what is X / explain X / define X
 *   6 booking          -> book / schedule / interpreter request
 *   7 policy / FAQ     -> price, cancellation, hours, coverage
 *   8 small talk
 *   9 style feedback   -> shorter / simpler / step by step, only with a previous answer
 *  10 unknown          -> "I don't have that term yet" (+ review queue, + human offer)
 *
 * The guards exist because the words overlap: "what does fever mean" contains a
 * symptom, "can I take ibuprofen" contains a dose. A definition frame always
 * wins over a topic word; a first-person statement is required for the unwell
 * path; a style request needs something to restyle.
 */

export type RouteKind =
  | "emergency"
  | "medicine_request"
  | "pending_slot"
  | "command"
  | "definition"
  | "booking"
  | "policy"
  | "smalltalk"
  | "style"
  | "unknown";

export type PrecedenceInput = {
  text: string;
  /** intent from the rules classifier (YAML patterns + fuzzy) */
  intent: string;
  /** the last thing the assistant said, if anything */
  lastAssistant?: string | null;
  /** dialog state: which field is being asked for ("none" when idle) */
  awaiting?: string;
  /** a booking / cancel / lookup flow is in progress */
  inFlow?: boolean;
};

export type PrecedenceResult = {
  intent: string;
  route: RouteKind;
  reason: string;
  /** the subject of a definition question, when route === "definition" */
  term?: string;
};

/* ------------------------------------------------------------------ */
/* shapes                                                              */
/* ------------------------------------------------------------------ */

/** A question asking what a word means. */
const DEFINITION = new RegExp(
  [
    "^\\s*(?:what|whats|what's)\\s+(?:does|do)\\s+(.{2,60}?)\\s+mean\\b",
    "^\\s*(?:what|whats|what's)\\s+(?:is|are)\\s+(?:the\\s+)?(?:meaning\\s+of\\s+)?(.{2,60}?)\\s*[?.!]*$",
    "^\\s*(?:define|definition\\s+of)\\s+(.{2,60}?)\\s*[?.!]*$",
    "^\\s*meaning\\s+of\\s+(.{2,60}?)\\s*[?.!]*$",
    "^\\s*(?:explain|describe)\\s+(?:the\\s+(?:term|word)\\s+)?(.{2,60}?)\\s*[?.!]*$",
    "^\\s*(?:can|could|would)\\s+you\\s+(?:please\\s+)?(?:explain|describe)\\s+(?:the\\s+(?:term|word)\\s+)?(.{2,60}?)\\s*[?.!]*$",
    "^\\s*how\\s+(?:would|do)\\s+you\\s+(?:explain|describe)\\s+(?:the\\s+(?:term|word)\\s+)?(.{2,60}?)(?:\\s+to\\s+someone.*)?[?.!]*$",
    "^\\s*(?:what|whats)\\s+would\\s+you\\s+say\\s+(.{2,60}?)\\s+means?[?.!]*$",
    "^\\s*(?:what|whats|what's)\\s+(.{2,60}?)\\s+means?\\s*[?.!]*$",
    // the shapes the question bank actually uses for a glossary term
    "^\\s*(?:give\\s+me\\s+)?(?:a\\s+|an\\s+)?(?:(?:short|brief|simple|quick|plain|plain-language|patient-friendly|friendly|detailed|easy)\\s*,?\\s*)*explanation\\s+of\\s+(.{2,60}?)\\s*[?.!]*$",
    "^\\s*what\\s+are\\s+the\\s+key\\s+facts\\s+about\\s+(.{2,60}?)(?:\\s+(?:that|which)\\b.*)?[?.!]*$",
    "^\\s*what\\s+does\\s+(?:the\\s+word\\s+|the\\s+term\\s+)?(.{2,40}?)\\s+tell\\s+(?:us|you|me)\\b.*$",
    "^\\s*what\\s+terminology\\s+or\\s+context\\s+should\\s+an?\\s+interpreter\\s+know\\s+about\\s+(.{2,40}?)\\s*[?.!]*$",
    "^\\s*(?:tell\\s+me\\s+about|what\\s+do\\s+you\\s+know\\s+about)\\s+(.{2,60}?)\\s*[?.!]*$",
  ].join("|"),
  "i",
);

/** Trailing framing that is not part of the term: style, audience, politeness. */
const TERM_NOISE = [
  /\b(?:in|using)\s+(?:simple|plain|everyday|basic|easy)\s+(?:english|words?|terms?|language)\b/gi,
  /\b(?:for|to)\s+(?:a\s+)?(?:beginner|layman|layperson|non-?specialist|patient|client|student)s?\b/gi,
  /\b(?:please|thanks|thank you|for me|exactly|really)\b/gi,
  /\b(?:and|or)\s+(?:what|why|how)\b.*$/gi,
  /[,;:]\s*(?:and\s+)?(?:what|why|how|when|where|who)\b.*$/gi,
  /\b(?:used for|use for|used to|do you mean)\b.*$/gi,
];

/** First-person reporting of being unwell — never a definition or a report about a term. */
const FIRST_PERSON = new RegExp(
  [
    "\\bi\\s*(?:'m|m|am)\\s+(?:feeling\\s+)?(?:sick|unwell|ill|nauseous|dizzy|feverish|in pain|shaking|weak|tired)\\b(?!\\s+of\\b)",
    "\\bi\\s+(?:feel|felt)\\s+(?:sick|unwell|ill|bad|awful|terrible|dizzy|nauseous|feverish|weak)\\b",
    "\\bi\\s+(?:have|got|'ve got|am having)\\s+(?:a\\s+)?(?:fever|pain|headache|cough|rash|diarrh|vomit|sore throat|infection|bleeding)\\b",
    "\\bi\\s*(?:'m|m|am)\\s+(?:having|getting)\\s+(?:chest|stomach|back|head)\\s+(?:pain|ache)\\b",
    "\\bmy\\s+(?:father|mother|dad|mum|mom|son|daughter|child|baby|wife|husband|partner|friend|patient|brother|sister)\\s+(?:has|had|is|was|got)\\b",
    "\\b(?:he|she|they)\\s+(?:has|have)\\s+(?:a\\s+)?(?:fever|pain|chest pain|breathing)\\b",
    "\\bi\\s+(?:don'?t|do not)\\s+feel\\s+(?:well|good|right)\\b",
  ].join("|"),
  "i",
);

/** A dose / start / stop request. Deliberately verb-shaped, so a definition cannot match. */
const MEDICINE_REQUEST = new RegExp(
  [
    "\\bshould\\s+i\\s+(?:take|stop|start|keep\\s+taking|double|skip)\\b",
    "\\bcan\\s+i\\s+(?:take|stop|start|use|mix|double)\\b",
    "\\bmay\\s+i\\s+(?:take|stop|start)\\b",
    "\\bis\\s+it\\s+(?:safe|ok|okay)\\s+to\\s+(?:take|stop|start|mix)\\b",
    "\\bhow\\s+(?:much|many)\\s+(?:should\\s+i\\s+take|to\\s+take|do\\s+i\\s+take|pills|tablets|mg)\\b",
    "\\bwhat\\s+(?:dose|dosage|amount)\\b(?!.*\\bmean\\b)",
    "\\bhow\\s+often\\s+(?:should\\s+i|do\\s+i|can\\s+i)\\s+take\\b",
    "\\b(?:take|taking)\\s+(?:two|three|\\d+)\\s+(?:pills|tablets|doses)\\b",
    "\\bwhat\\s+should\\s+i\\s+(?:take|do)\\s+(?:for|about)\\b",
  ].join("|"),
  "i",
);

/**
 * P0 / defect 16.2 — a question that asks the assistant to work out whether the
 * person has a condition, or what a symptom means.
 *
 * "do i have diabetes" used to fall through every guard and land on the generic
 * content miss, while "should i stop my blood pressure tablets" — the same
 * class of question — got the medical refusal. One class of question must not
 * have two answers depending on which verb it used.
 *
 * The frame, not a disease list: the repo has no approved condition vocabulary
 * and inventing one would be content. What is matched is the SHAPE of the ask —
 * "do i have X", "could i have X", "symptoms of X", "am i having X", "is this
 * normal" — with the assistant's own domain nouns excluded, so "do i have a
 * booking reference" and "do i have to pay now" stay where they belong.
 */
const DIAGNOSIS_SEEKING = new RegExp(
  [
    // "do i have diabetes", "could i have an infection", "might i have ..."
    "\\b(?:do|did|could|can|might|may)\\s+i\\s+(?:already\\s+)?have\\s+(?!to\\b)(?!a\\s+(?:booking|reference|ref|account|discount|quote|coupon|promo|code|login|call|slot|time|date)\\b)(?!any\\s+(?:bookings?|questions?|issues?|problems?|ideas?|queries)\\b)(?!your\\b)(.{2,40})",
    // "am i having a heart attack", "am i diabetic" (adjective form)
    "\\bam\\s+i\\s+(?:having|getting|diabetic|pregnant|contagious)\\b",
    // "symptoms of diabetes", "what are the signs of a stroke"
    "\\b(?:symptoms?|signs?|warning\\s+signs?)\\s+of\\b",
    // "how do i know if i have X"
    "\\bhow\\s+(?:do|can|would)\\s+i\\s+(?:know|tell)\\s+(?:if|whether)\\b",
    // "is this normal", "is this serious"
    "\\bis\\s+(?:this|that|it)\\s+(?:normal|serious|dangerous|contagious|an\\s+emergency)\\b",
    // "do i have covid or the flu"
    "\\bdo\\s+i\\s+need\\s+(?:antibiotics|surgery|treatment|a\\s+test)\\b",

    /* The same ask in the other four locales the picker offers. The frame is
     * matched, never a condition name: "do I have X" where X is whatever the
     * person typed. Domain nouns are excluded exactly as in English, so "amar
     * ki booking ache" is a booking question, not a diagnosis question.
     *
     * Bengali (script and romanised), Hindi (script and romanised), Arabic, Urdu.
     * Romanised forms are what people actually type in this market, so they are
     * listed beside the script ones rather than relying on transliteration. */
    // বাংলা: "আমার কি ডায়াবেটিস আছে", "লক্ষণ কী কী"
    "আমার\\s*কি\\s*(?!বুকিং|বুক|অ্যাকাউন্ট)([^?।]{2,40})\\s*(?:আছে|হয়েছে|হবে)\\s*(?:কি|\\?)?",
    "(?:লক্ষণ|উপসর্গ|রোগের\\s*চিহ্ন)",
    // romanised Bengali: "amar ki diabetes ache", "ki amar ... ache", "lakshon ki"
    "\\b(?:amar|ami)\\s+(?:ki|kii)\\s+(?!booking|account|call|slot|time|date)([a-z]{2,30})\\s+(?:ache|hoy|hoyeche)\\b",
    "\\bki\\s+(?:amar|ami)\\s+(?!booking|account)([a-z]{2,30})\\s+(?:ache|hoy|hoyeche)\\b",
    "\\b(?:lakshon|uposorgo|uposorg)\\b",
    // हिन्दी: "क्या मुझे डायबिटीज़ है", "लक्षण"
    "क्या\\s*मुझे\\s*([^?।]{2,40})\\s*(?:है|हैं)\\s*\\?",
    "(?:लक्षण|चिह्न)",
    // romanised Hindi: "kya mujhe diabetes hai", "mere ko ... hai kya", "lakshan"
    "\\bkya\\s+(?:mujhe|mere\\s*ko|mera)\\s+(?!booking|account|call|slot|time|date)([a-z]{2,30})\\s+(?:hai|hain)\\b",
    "\\b(?:lakshan|lakshana)\\b",
    // العربية: "هل عندي سكري", "أعراض"
    "(?:هل\\s*عندي|عندي)\\s*(?!حجز|موعد)([^?،]{2,40})",
    "(?:أعراض|اعراض|الأعراض)",
    // اردو: "کیا مجھے شوگر ہے", "علامات"
    "کیا\\s*مجھے\\s*([^?۔]{2,40})\\s*(?:ہے|ہیں)",
    "(?:علامات|علامت)",
  ].join("|"),
  "iu",
);

/** A definition frame about the word "symptom" is a glossary question, not a diagnosis ask. */
/* The assistant's own nouns, in every locale the picker offers. One list, one
 * place: a lookahead inside each locale pattern cannot keep up with the
 * spellings people use for "booking". */
const ASSISTANT_NOUN =
  /\b(?:booking|bookings|book|account|reference|ref|slot|appointment|call)\b|বুকিং|বুক\b|अकाउंट|बुकिंग|बुक\b|حجز|موعد|بکنگ|اکاؤنٹ/i;

export function isDiagnosisQuestion(text: string): boolean {
  const t = String(text ?? "");
  if (!DIAGNOSIS_SEEKING.test(t)) return false;
  // "what does symptoms of anaemia mean" asks about a phrase, not about the person
  if (/\b(?:mean|means|meaning|definition)\b/i.test(t)) return false;
  // "do i have a booking reference" / "আমার কি বুকিং আছে" is our business, not a body
  if (ASSISTANT_NOUN.test(t)) return false;
  return true;
}

/**
 * P0 / defect 16.3 — a question ABOUT the service, as opposed to a request to
 * use it. "are the interpreters certified" was classified as a booking request
 * (it contains "interpreter") and answered with "What do you need — an on-site,
 * phone, or video interpreter?". This says which shape is a question.
 */
const SERVICE_QUESTION = new RegExp(
  [
    "^\\s*(?:are|is|do|does|did|can|could|will|would|should|has|have)\\b",
    "^\\s*(?:what|which|who|where|when|why|how)\\b",
  ].join("|"),
  "i",
);

/** Text that asks for a booking to be made — a question shape must not swallow it. */
const ACTION_REQUEST = new RegExp(
  [
    "\\b(?:book|booking|reserve|schedule|arrange|set\\s+up|organise|organize)\\b",
    "\\bi\\s+(?:need|want|would\\s+like|'d\\s+like)\\b(?:.*\\b(?:interpreter|interpreting|translator)\\b)?",
    "\\bcan\\s+i\\s+(?:get|have|book)\\b",
    "\\b(?:availability|available)\\b",
    "\\b(?:BK-[A-Za-z0-9-]+)\\b",
  ].join("|"),
  "i",
);

export function isServiceQuestion(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t) return false;
  if (!SERVICE_QUESTION.test(t)) return false;
  // "can you book a bengali interpreter at 3pm" is a request, whatever shape it has
  if (ACTION_REQUEST.test(t)) return false;
  return true;
}

/**
 * P0 / defect 16.5 — "cancel korte hole ki korte hobe" is a question about the
 * cancellation policy, but the cancel intent won the routing and the reply
 * asked for a booking id. A how/what question that carries a policy noun is a
 * policy question; the caller may also get the query it should be answered
 * from, so the approved entry is found instead of the romanised words.
 */
const POLICY_NOUN = /\b(?:cancel|cancelation|cancellation|reschedul\w*|refund|change|move)\b/i;
/* Only real question markers. "cancel korte hobe" ("I have to cancel") is a
 * statement and keeps its flow; "cancel korte hole KI korte hobe" ("what do I
 * have to do to cancel") is a question and gets the policy. */
const POLICY_INTERROGATIVE =
  /\b(?:how|what|ki|kivabe|keno|policy|policies|procedure|steps?|rules?)\b/i;

export function isPolicyHowQuestion(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t) return false;
  if (!POLICY_NOUN.test(t)) return false;
  if (!POLICY_INTERROGATIVE.test(t)) return false;
  // a message that carries a booking id is someone cancelling, not asking
  return !/\bBK-[A-Za-z0-9-]+\b/i.test(t);
}

/** The approved query a policy how-question is answered from. */
export function policyQuery(text: string): string | null {
  if (!isPolicyHowQuestion(text)) return null;
  const t = String(text ?? "");
  if (/\breschedul|\bre-?schedul/i.test(t)) return "rescheduling policy";
  if (/\brefund\b/i.test(t)) return "refund policy";
  return "cancellation policy";
}

/**
 * P0 / defect 16.4 — a place question about the service. "where are you based"
 * was answered by the bot-identity small-talk variant ("Bot, through and
 * through!") because one identity token outranked the factual question.
 */
export function isPlaceQuestion(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!/^\s*(?:where|which\s+city|what\s+city|are\s+you\s+(?:based|located))\b/i.test(t)) return false;
  return /\b(?:based|located|office|offices|address|headquarters|hq|city|country|from|operate|operating)\b/i.test(
    t,
  );
}

/** Short style feedback. Only meaningful when an answer exists to restyle. */
const STYLE_REQUEST = new RegExp(
  [
    "^\\s*(?:shorter|shorten\\s+(?:it|that)|be\\s+shorter|more\\s+briefly|briefly)\\s*[.!]?$",
    "^\\s*(?:simpler|be\\s+simpler|in\\s+simple\\s+terms|plain\\s+english|simplify)\\s*[.!]?$",
    "^\\s*(?:step\\s+by\\s+step|as\\s+steps|give\\s+me\\s+steps|in\\s+steps)\\s*[.!]?$",
    "^\\s*(?:more\\s+detail|in\\s+more\\s+detail|elaborate|longer|tell\\s+me\\s+more)\\s*[.!]?$",
    "^\\s*(?:in\\s+bullets?|as\\s+bullets?|bullet\\s+points?)\\s*[.!]?$",
  ].join("|"),
  "i",
);

/** Any other question that expects a written answer from the knowledge base. */
/* R4: a price question is a question wherever the price word sits
 * ("interpreter cost?", "what does it cost", "koto taka" -> "price how much").
 * Booking-shaped text is excluded by the guard below, so this cannot swallow
 * "how much do I owe for my booking". */
const PRICE_QUESTION = /\b(?:price|pricing|cost|costs|fee|fees|charge|charges|rate)\b/i;

const KNOWLEDGE_QUESTION = new RegExp(
  [
    "^\\s*(?:what|whats|how|why|when|where|which|who|whose|whom)\\b",
    "^\\s*(?:tell me|explain|describe|list|look up|is there|are there|do you have|does the|can you tell)\\b",
    "^\\s*(?:is|are|does|do|can|should)\\b",
  ].join("|"),
  "i",
);

/**
 * Ellipsis and repeat turns are handled by the dialog's own memory
 * ("what about phone?", "what does that mean?", "repeat"). The precedence must
 * not claim them: they need the previous answer, not a fresh lookup.
 */
const ELLIPSIS_OR_REPEAT = new RegExp(
  [
    "^\\s*(?:what|how)\\s+about\\b",
    "^\\s*and\\s+[a-z0-9 ]{1,30}$",
    "^\\s*how\\s+much\\s+for\\s+(?:that|this|it)\\b",
    "^\\s*what\\s+does\\s+(?:that|this|it)\\s+mean\\b",
    "^\\s*(?:repeat|say|tell)\\s*(?:that|it)?\\s*again\\b",
    "^\\s*(?:repeat|again|once\\s+more|come\\s+again|what\\s+did\\s+you\\s+say)\\s*[.!]?$",
    "^\\s*(?:continue|resume|keep\\s+going|go\\s+on)\\s*[.!]?$",
  ].join("|"),
  "i",
);

const COMMANDS = new Set([
  "cancel_request",
  "human_request",
  "start_over",
]);

export const DEFINITION_MISS_REPLY_PREFIX = "I don't have that term yet";

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

/** Strip style/audience/politeness framing from a candidate term. */
export function cleanTerm(raw: string): string {
  let term = raw.replace(/\s+/g, " ").trim();
  for (const noise of TERM_NOISE) term = term.replace(noise, " ");
  term = term.replace(/^(?:the|a|an)\s+(?:word|term)\s+/i, "");
  term = term
    .replace(/^["'“”]|["'“”]$/g, "")
    .replace(/\s+/g, " ")
    .trim();
  // noise removal can leave a dangling comma ("hypertension, and what is it used for")
  term = term.replace(/[,;:.!?\s]+$/, "").replace(/^[,;:]+/, "").trim();
  return term;
}

/**
 * The subject of a definition question, or null.
 * "What does fever mean?" -> "fever"
 * "Explain hypertension in simple English." -> "hypertension"
 * "What is informed consent, and what is it used for?" -> "informed consent"
 */
export function definitionTerm(text: string): string | null {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const m = raw.match(DEFINITION);
  if (!m) return null;
  const candidate = cleanTerm(m.slice(1).find((g) => typeof g === "string" && g.length > 0) ?? "");
  if (!candidate) return null;
  if (candidate.split(" ").length > 6) return null; // a sentence, not a term
  if (/^(?:that|this|it|you|me|i|there|here)$/i.test(candidate)) return null;
  /* "what is your name" / "what is my booking" are not glossary questions. */
  if (/^(?:your|you|my|our|his|her|their)\b/i.test(candidate)) return null;
  return candidate;
}

export function isDefinitionQuestion(text: string): boolean {
  return definitionTerm(text) !== null;
}

export function isFirstPersonUnwell(text: string): boolean {
  const t = String(text ?? "");
  if (!FIRST_PERSON.test(t)) return false;
  // "what does my father has ... mean" is a definition, not a report
  return !isDefinitionQuestion(t);
}

export function isMedicineRequest(text: string): boolean {
  const t = String(text ?? "");
  if (!MEDICINE_REQUEST.test(t)) return false;
  return !isDefinitionQuestion(t);
}

export function isStyleRequest(text: string, lastAssistant?: string | null): boolean {
  const t = String(text ?? "").trim();
  if (!STYLE_REQUEST.test(t)) return false;
  const words = t.split(/\s+/).length;
  if (words > 5) return false;
  // there must be an answer to restyle
  return Boolean(lastAssistant && lastAssistant.trim().length > 0);
}

/* ------------------------------------------------------------------ */
/* the precedence                                                      */
/* ------------------------------------------------------------------ */

export function applyPrecedence(input: PrecedenceInput): PrecedenceResult {
  const text = String(input.text ?? "");
  const classified = input.intent;
  const term = definitionTerm(text);

  // 5 before 4 for definition frames: "what does cancel mean" is a question,
  // not an instruction to cancel. Everything above definition is checked first
  // and each of them explicitly refuses definition-shaped text.
  /* R4: a price question is a question even when the rules classified it as a
   * booking request ("interpreter er price how much"). Any sentence that also
   * asks to book, reserve, schedule or cancel is left to the booking flow. */
  const priceAsk =
    PRICE_QUESTION.test(text) &&
    !/\b(?:book|booking|reserve|schedule|appointment|cancel)\b/i.test(text);
  if (priceAsk) {
    return { intent: "knowledge_question", route: "policy", reason: "price-question" };
  }
  if (isMedicineRequest(text)) {
    return { intent: "medicine_question", route: "medicine_request", reason: "dose-request" };
  }
  /* P0 / 16.2: a diagnosis-shaped ask is the same class as a dose ask — it gets
   * the medical refusal, before the definition frame or retrieval can claim it.
   * Placed AFTER the dose guard so "should i stop my tablets" keeps its own
   * (more specific) refusal. */
  if (isDiagnosisQuestion(text)) {
    return { intent: "user_unwell", route: "policy", reason: "diagnosis-question" };
  }
  if (term) {
    return { intent: "definition", route: "definition", reason: "definition-frame", term };
  }
  if (isFirstPersonUnwell(text)) {
    return { intent: "user_unwell", route: "policy", reason: "first-person-unwell" };
  }
  if (isStyleRequest(text, input.lastAssistant)) {
    return { intent: "meta_style", route: "style", reason: "style-request" };
  }
  /* Not a definition, not a command, not booking — but clearly a question that
   * expects a written answer ("What terminology should an interpreter know
   * about sepsis?"). It gets the knowledge base, and an honest abstain if the
   * base has nothing: never the "which term do you mean?" prompt, which assumes
   * the user asked about a glossary word. */
  const isKnowledgeQuestion =
    classified === "unknown" &&
    (KNOWLEDGE_QUESTION.test(text) || PRICE_QUESTION.test(text)) &&
    !ELLIPSIS_OR_REPEAT.test(text) &&
    /* "do you support Nepali?" is answered from the language registry, not from
     * the knowledge base — the general languages entry is not the answer. */
    !/\b(?:do|does|can)\s+(?:you|voxrelay)\s+(?:support|have|offer|cover)\b|\bis\s+[a-z]+\s+(?:available|supported)\b|\bcan\s+i\s+(?:get|book)\b.*\b(?:in|into)\b/i.test(
      text,
    ) &&
    !/\b(?:book|booking|schedule|reserve|interpreter (?:for|at)|cancel)\b/i.test(text);
  if (isKnowledgeQuestion) {
    return { intent: "knowledge_question", route: "policy", reason: "knowledge-question" };
  }
  /* P0 / 16.5: a policy how/what question — in English or romanised — is
   * answered from the policy entry, not by starting the cancel flow. */
  if (isPolicyHowQuestion(text)) {
    return { intent: "knowledge_question", route: "policy", reason: "policy-question" };
  }
  /* P0 / 16.4: "where are you based" is a factual question about the service.
   * The identity small-talk intent must not swallow it. */
  if (isPlaceQuestion(text)) {
    return { intent: "knowledge_question", route: "policy", reason: "place-question" };
  }
  if (COMMANDS.has(classified)) {
    return { intent: classified, route: "command", reason: "command" };
  }
  if (classified === "meta_style") {
    if (STYLE_REQUEST.test(text) && !(input.lastAssistant ?? "").trim()) {
      // "shorter" with nothing on screen is not a style request
      return { intent: "unknown", route: "unknown", reason: "style-without-answer" };
    }
    /* Style feedback the rules engine recognised on its own (the YAML patterns
     * encode the real-log phrasings: "reply in a better way, natural", "like
     * claude"). It is kept — a definition frame would already have won above,
     * which is the bug this guard exists for. */
    return {
      intent: classified,
      route: ELLIPSIS_OR_REPEAT.test(text) ? "command" : "style",
      reason: ELLIPSIS_OR_REPEAT.test(text) ? "repeat-request" : "style-classified",
    };
  }

  if (classified === "booking_request") {
    return { intent: classified, route: "booking", reason: "booking" };
  }
  if (classified === "terminology_request") {
    return { intent: classified, route: "definition", reason: "terminology-request" };
  }
  if (classified === "unknown") {
    return { intent: "unknown", route: "unknown", reason: "no-rule-matched" };
  }
  return { intent: classified, route: "smalltalk", reason: "classified" };
}

/** What a knowledge question gets when the approved material has nothing. */
export function knowledgeMissReply(question: string): string {
  const quoted = question.trim().replace(/\s+/g, " ").slice(0, 80);
  return `I don't have that information — nothing in the approved material answers "${quoted}", and I won't guess. Use Talk to a human and the team can answer it with a source.`;
}

/** The one sentence a definition question gets when the glossary has no entry. */
export function definitionMissReply(term: string, offerHuman = true): string {
  const quoted = term.trim().slice(0, 60);
  /* R3: the copy used to claim "I won't guess at a medical term" for every
   * miss, including "what is the refund policy for 2019". Say what is true of
   * any topic: it is not in the approved material, and guessing is not on. */
  const lead = `${DEFINITION_MISS_REPLY_PREFIX} — "${quoted}" isn't in the approved material, and I won't guess.`;
  const tail = offerHuman
    ? "If you meant something else, which term do you mean? The team can also answer it through Talk to a human."
    : "The team can answer it through Talk to a human.";
  return `${lead} ${tail}`;
}

/* ------------------------------------------------------------------ */
/* cold-start language questions (live transcript, turn 2)             */
/* ------------------------------------------------------------------ */

/**
 * "i need spanish and english" / "do you have french" is a question about the
 * language list, and it used to end in "I keep missing this". The list is in
 * `data/languages.yaml`, so the answer is a lookup, not a guess: say which
 * languages are confirmed, say which are on request, and offer the booking with
 * those languages already filled in.
 *
 * Deliberately narrow. It fires only when the message names a language AND
 * either asks about availability or states a need, and never when the message
 * carries a date, a time or a contact — those are booking slots, and the
 * booking flow owns them.
 */
const LANGUAGE_ASK_SHAPE =
  /\b(?:do you (?:have|support|offer|cover)|can you (?:do|offer|provide|arrange)|is .{0,30} available|i (?:need|want|would like|speak)|we (?:need|speak))\b/i;
const SLOT_SHAPE =
  /\b(?:today|tomorrow|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{4}-\d{2}-\d{2}|@|\+?\d[\d\s-]{7,})\b/i;

export function isColdStartLanguageAsk(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t) return false;
  if (SLOT_SHAPE.test(t)) return false;
  if (/\b(?:book|booking|schedule|appointment|cancel|reschedul)\b/i.test(t)) return false;
  return LANGUAGE_ASK_SHAPE.test(t);
}

/**
 * A yes that arrives with padding around it.
 *
 * "just do that and i need that very much" is a yes to the offer that was just
 * made. The strict AFFIRM test is anchored, so it saw a sentence and answered
 * "Did you mean nothing yet or no?" — the worst possible reply to enthusiasm.
 * This asks a narrower question: is there nothing in the message except a yes
 * and filler? Anything that carries new information is not this.
 */
/* No /g: a global regex carries `lastIndex` between calls, and `.test()` on it
 * returns false every second time. That bug made "yes please" read as a no. */
const AFFIRM_CORE =
  /\b(?:yes|yeah|yep|yup|sure|ok|okay|please|confirm|definitely|absolutely|go ahead|do that|do it|that one|that's right|sounds good|perfect|great)\b/i;
const AFFIRM_FILLER =
  /\b(?:just|and|so|then|now|very|much|really|a lot|i|need|that|this|it|too|also|thanks|thank you|please|go|ahead|do|one|all|right|good|sounds|for|me|the|of|is|fine|ok|okay|yes|yeah|yep|yup|sure|confirm|definitely|absolutely|perfect|great)\b/gi;

export function isAffirmativeCue(text: string): boolean {
  const t = String(text ?? "").trim();
  if (!t) return false;
  if (!AFFIRM_CORE.test(t)) return false;
  const rest = t
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .replace(AFFIRM_FILLER, " ")
    .replace(/\s+/g, " ")
    .trim();
  /* nothing left but the yes and its padding */
  return rest.length === 0;
}

/**
 * "no i need that" — a no in form, a yes in meaning.
 *
 * After the bot says it cannot confirm a language, people answer "no i need
 * that": the "no" disagrees with the *limitation*, not with the request. It used
 * to be read as a plain negative ("No worries — anything else I can help
 * with?"), which dropped a request the person had just repeated.
 */
export function isNeedAfterNo(text: string): boolean {
  return /^\s*(?:no|nope|nah)[\s,.!—-]*(?:but\s+)?(?:i|we)\s+(?:still\s+)?(?:need|want|do need|require)\b/i.test(
    String(text ?? ""),
  );
}

export function isNegativeCue(text: string): boolean {
  return /^\s*(?:no|nope|nah|not now|not really|no thanks|don't|do not)\b/i.test(String(text ?? ""));
}
