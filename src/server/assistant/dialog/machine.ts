/**
 * Dialog manager (Phase 3, task 1) — deterministic state machine, no LLM.
 *
 * Per user message: normalize -> detect intent -> update session state ->
 * choose action (reply | retrieve | ask_for_field | call_tool | confirm |
 * handoff) -> execute (retry once on failure) -> check result -> build reply.
 * Hard cap: config.dialog.maxSteps iterations; a failing step retries once,
 * then apologizes and hands off (never showing raw errors).
 *
 * Every operation is logged as a StepLog (intent, action, tool, duration,
 * success) and persisted with the session state for the debug endpoint.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { assistantConfig } from "../config";
import { expandTextspeak } from "./routing/textspeak";
import { classify } from "../rules/classify";
import { MIN_OVERLAP, coverageSufficient, isQuestionLike } from "../knowledge/answer";
import {
  diagnosisReply,
  findDrug,
  medicineReply,
  missingTermReply,
  unwellReply,
} from "./safety";
import { detectEmergency, emergencyReply } from "./emergency";
import { composeInterruption, joinReplies } from "./composer";
import {
  fallbackMenu,
  groupsReply,
  isMenuWord,
  registryTurn,
  unknownMenu,
} from "../topics/menu-turn";
import { matchGroup, matchTopic } from "../topics/registry";
import {
  applyPrecedence,
  isNegativeCue,
  isAffirmativeCue,
  isNeedAfterNo,
  isColdStartLanguageAsk,
  isDiagnosisQuestion,
  isPlaceQuestion,
  isPolicyHowQuestion,
  isServiceQuestion,
  policyQuery,
  definitionMissReply,
  knowledgeMissReply,
  type RouteKind,
} from "../rules/precedence";
import { log } from "../../lib/logger";
import {
  findLanguageMentions,
  languageQuestion,
  languageReask,
  onRequestSentence,
  partnerQuestion,
  supportedList,
  unsupportedSentence,
  didYouMean,
} from "./languagePair";
import { findLanguageByNameOrCode } from "./languages";
import {
  bareServiceWord,
  isBareLanguageOnly,
  isHingedLanguageOnly,
  languageLabels,
  stripLanguageLead,
  LANGUAGE_QUESTION,
  SERVICE_QUESTION,
} from "./routing/languageAsk";

import { decideReply, trailingSameIntentCount } from "../rules/reply";
import { normalize } from "../rules/normalize";
import { knowledgeReply, type KnowledgeAnswer } from "../knowledge/answer";
import { getKnowledge } from "../knowledge/loader";
import { isGibberish } from "../rules/gibberish";
import { loadIntents, loadVocab } from "../rules/load";
import { analyzeSentiment } from "../nlu/sentiment";
import { detectLanguage, localeName, type Language } from "../understand/language";
import { answerLocale, detectScript, romanize } from "../nlu/romanized";
import {
  TOPICS,
  asksForTopic,
  detectNegation,
  stripMentions,
  type TopicDef,
} from "./negation";
import {
  EXCLUDED_FALLBACK,
  REPEAT_INTENTS,
  REPEAT_THIRD,
  applyStyle,
  isContinuationWord,
  loadOffers,
  matchOffer,
  repeatCount,
  styleAck,
  pickStyle,
  toSteps,
} from "./phase3b";
import {
  extractSlots,
  hasContact,
  contactOf,
  maskContact,
  matchLanguagePair,
  extractLanguageSlot,
  sanitizeUserText,
  stripCorrection,
  type BookingFields,
} from "./slots";
import {
  freshState,
  normalizeState,
  appendSteps,
  firstMissingField,
  REQUIRED_FIELDS,
  type DialogState,
  type StepLog,
} from "./state";
import { callTool, type ToolContext, type ToolResult } from "./tools";
import { formatSlot, isFuture, parseDate, parseTime } from "./datetime";
import { leadTimeHours, firstSlotAfter, insideLeadTime } from "./leadtime";
import type { BookingStore } from "./store";

/* ------------------------------------------------------------------ */
/* public types                                                        */
/* ------------------------------------------------------------------ */

/** Minimal rate limiter interface (implemented by SlidingWindowLimiter). */
export type RateLimiter = {
  allow(key: string, limit: number, windowMs: number, now?: number): boolean;
};

export type DialogDeps = {
  store: BookingStore;
  now?: () => Date;
  handoff?: (args: {
    reason: string;
    summary: string;
    conversationId?: string;
  }) => Promise<string | null>;
  knowledge?: (
    query: string,
    previous: string | null,
    opts?: { excludeFileIds?: Set<string>; coverageText?: string },
  ) => { text: string; debug: Record<string, unknown> } | null;
  rateLimiter?: RateLimiter;
  maxSteps?: number;
  toolFailures?: Record<string, "once" | "always">;
  injectResults?: Record<string, ToolResult>;
};

export type DialogInput = {
  /** raw user message */
  text: string;
  /** all user messages in the conversation, oldest first (current last) */
  historyUser: string[];
  lastAssistant: string | null;
  /** loaded via normalizeState(topicTrail) */
  state: DialogState;
  conversationId?: string;
  /** R0: signed session id — the primary rate-limit key. */
  sessionId?: string;
  clientIp?: string;
  /** R4: the language chosen in the picker; only used when the message itself
   *  carries no signal (a bare "thanks" in a Bengali conversation). */
  pickedLocale?: string;
};

export type DialogOutcome = {
  text: string;
  state: DialogState;
  /** step logs produced by THIS call (also appended to state.lastSteps) */
  steps: StepLog[];
  debug: {
    intent: string;
    confidence: number;
    matchedPattern: string | null;
    tone: "casual" | "formal";
    escalated: boolean;
    retrieval?: KnowledgeAnswer["debug"];
    iterations: number;
    rateLimited: boolean;
    flow: string;
    awaiting: string;
    /** R9 §3: the registry topic this turn asked for, when it has no content */
    topicRequest?: { id: string; status: string; label: string };
  };
  /** Phase 3E (D.1/B): tappable options for the reply, when the manager has
   * a closed set to offer (re-ask buttons, "did you mean X or Y?"). */
  quickReplies?: string[];
};

/* ------------------------------------------------------------------ */
/* rate limiter (in-memory sliding window, per session + per IP)       */
/* ------------------------------------------------------------------ */

export class SlidingWindowLimiter {
  private hits = new Map<string, number[]>();

  allow(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
    const arr = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (arr.length >= limit) {
      this.hits.set(key, arr);
      return false;
    }
    arr.push(now);
    this.hits.set(key, arr);
    return true;
  }
}

/** Shared limiter for the running server process. */
export const dialogRateLimiter = new SlidingWindowLimiter();

/* ------------------------------------------------------------------ */
/* text helpers                                                        */
/* ------------------------------------------------------------------ */

// Prefix-style so "yes please" / "yes, that's right" count, while
// "please change the date" does NOT (must not trigger a confirm).
const AFFIRM =
  /^(?:yes|yeah|yep|yup|sure|absolutely|of course|go ahead|confirm\w*|correct(?!\s+[a-z]))\b|^y$|^yep$|^sure\.$/i;
const NEG = /^(?:no|nope|nah|not|wrong|n)(?:\s+(?:thanks|really))?(!+|\.*)?$|^(?:that's wrong|not quite)$/i;
const HOW_SHAPE = /^\s*how\b/i;
/** Words an answer has to contain before it can be an answer to "where". */
const PLACE_WORDS = /\b(?:based|located|office|offices|address|headquarters|hq|city|country|countries|operate|operates|operating)\b/i;
const BACK = /^(back|go back|previous|prev)(!|\.)?$/;
const START_OVER = /\b(start over|start again|restart|from scratch)\b/;
const BARE_CANCEL = /^(cancel|abort|stop|never mind|nevermind|forget it)( the| my)?( booking| appointment)?(!|\.)?$/;
const CONTINUE = /^(continue|resume|keep going|go on|pick up where we left off)(!|\.)?$/;

/* ---------- Phase 3E: language status, contact refusal, filler ---------- */

/** D.4 — "ok", "ok take it", "hmm": not an answer, just filler. */
const FILLER =
  /^(?:ok|okay|k+|hmm+|hm+|mm+|uh+|um+|err*|alright|right|sure|fine|yeah|yep|ok take it|okay take it|take it|go on|and\?*)(?:\s+(?:then|so|ok|okay|take it))?[.!]*$/i;

/** D.3 — refusing a phone number (the wording varies wildly in real chats). */
const CONTACT_REFUSAL =
  /\b(?:don'?t|do not|dont|doesn'?t|no|without|not)\s+(?:even\s+)?(?:have\s+|own\s+|got\s+)?(?:a\s+|any\s+|my\s+)?(?:phone|number|mobile|cell|telephone)\b|^(?:no|not?)\s*(?:phone|number|mobile|cell)$|can\s+i\s+(?:use|give|just\s+give)\s+(?:you\s+)?(?:my\s+)?e-?mail|(?:use|give)\s+(?:my\s+)?e-?mail\s+instead|(?:just\s+)?(?:my\s+)?e-?mail\s+(?:is\s+)?(?:fine|ok|okay|only)|only\s+(?:my\s+)?e-?mail/i;

/** D.3 — refusing both channels at once. */
const REFUSE_BOTH =
  /\b(?:don'?t|do not|won'?t|not)\s+want\s+to\s+(?:give|share|leave)\s+(?:either|any|a\s+(?:phone|number)|contact)|\bneither\b|\bno\s+contact\b|i'?d\s+rather\s+not|^(?:skip|pass|not\s+now|later)$/i;

/** D.4 — the pending question again, in different words. */
const ALT_ASK: Record<string, string> = {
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
const FIELD_BUTTONS: Record<string, string[]> = {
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

/**
 * Phase 3E (E.3): "i mean X" / "no, i meant X" — a correction of the last term.
 * Returns the term, stripped of quotes and trailing punctuation.
 */
function correctionTarget(text: string): string | null {
  const m = String(text ?? "")
    .trim()
    .match(
      /^(?:no[,.\s]+)?(?:sorry[,.]?\s+)?(?:i\s+(?:mean|meant)|i\s+was\s+asking\s+about|i\s+said)\s+(.{2,60})$/i,
    );
  if (!m || !m[1]) return null;
  const term = m[1]
    .replace(/^(?:the\s+)?(?:term|word)\s+/i, "")
    .replace(/[.?!,;:]+$/g, "")
    .replace(/^["'“”]|["'“”]$/g, "")
    .trim();
  if (!term || term.split(/\s+/).length > 4) return null;
  if (/^(?:it|that|this|you|yes|no|ok|okay)$/i.test(term)) return null;
  return term;
}

function humanFieldName(field: string): string {
  switch (field) {
    case "service": return "service type";
    case "language": return "two languages";
    case "date": return "date";
    case "time": return "time";
    case "contact": return "contact details";
    case "duration": return "duration";
    case "setting": return "setting";
    case "timezone": return "timezone";
    default: return "detail";
  }
}
/** Phase 3D (change 7): "my booking" lookup triggers (never a cancel phrase). */
const MY_BOOKING =
  /\b(?:my|the|check|show|find|look up|status(?:\s+of)?|where(?:'s|\s+is)|what(?:'s|\s+is))\s+(?:the\s+)?(?:my\s+)?booking\b|\bbooking status\b/i;

function fieldFromWord(w: string): string | null {
  const t = w.trim().toLowerCase();
  if (/^(service|type|mode)$/.test(t)) return "service";
  if (/^(language|lang)$/.test(t)) return "language";
  if (/^(date|day)$/.test(t)) return "date";
  if (/^(time|when)$/.test(t)) return "time";
  if (/^(contact|email|phone|number|address)$/.test(t)) return "contact";
  if (/^(duration|length|long)$/.test(t)) return "duration";
  if (/^(setting|location|where)$/.test(t)) return "setting";
  if (/^(specialty|speciality|reason)$/.test(t)) return "specialty";
  if (/^(notes?|comments?)$/.test(t)) return "notes";
  if (/^(timezone|tz|zone)$/.test(t)) return "timezone";
  return null;
}

/* R4: translations of the flow's questions live in dialog/questions.yaml.
 * English stays in the switch below, so a data file can only ADD a language. */
let flowQuestions: Record<string, Record<string, string>> | null = null;
function loadFlowQuestions(): Record<string, Record<string, string>> {
  if (flowQuestions) return flowQuestions;
  try {
    const raw = readFileSync(
      path.join(process.cwd(), "src", "server", "assistant", "dialog", "questions.yaml"),
      "utf8",
    );
    const doc = parse(raw) as Record<string, unknown>;
    const out: Record<string, Record<string, string>> = {};
    for (const loc of ["bn", "hi"]) {
      const table = doc[loc];
      if (table && typeof table === "object") {
        out[loc] = Object.fromEntries(
          Object.entries(table as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
        );
      }
    }
    flowQuestions = out;
    return out;
  } catch (err) {
    /* Never silent: a broken translation file must not look like "no
     * translations exist" — it falls back to English AND says so in the log. */
    log("flow_questions_load_error", { name: err instanceof Error ? err.name : "unknown" });
    flowQuestions = {};
    return flowQuestions;
  }
}

/* R4: "Got it: X and Y." is built by the language-pair parser. Only the lead-in
 * is translated here — the language names stay exactly as the glossary writes
 * them, because a wrong language name is a booking error, not a typo. */
const ECHO_LEAD: Record<"bn" | "hi", string> = {
  bn: "বুঝেছি:",
  hi: "समझ गया:",
};
function localizeEcho(echo: string, locale?: "bn" | "hi"): string {
  if (!locale) return echo;
  if (!echo.startsWith("Got it:")) return echo;
  return `${ECHO_LEAD[locale]}${echo.slice("Got it:".length)}`;
}

/** Test hook: the parsed translations, without re-reading the file. */
export function loadFlowQuestionsForTest(): Record<string, Record<string, string>> {
  return loadFlowQuestions();
}

function askText(field: string, locale?: "bn" | "hi"): string {
  if (locale) {
    const translated = loadFlowQuestions()[locale]?.[field];
    if (translated) {
      return translated.replace(
        "{tz}",
        assistantConfig.booking.defaultTimezone,
      );
    }
  }
  switch (field) {
    case "service":
      return "What do you need — an on-site, phone, or video interpreter?";
    case "language":
      return languageQuestion();
    case "date":
      return "What date works for you? (for example: tomorrow, next Monday, or 12 Dec)";
    case "time":
      return "What time should it start? (for example: 3pm or 15:00)";
    case "contact":
    case "email":
    case "phone":
      return "What's the best email or phone number to reach you?";
    case "duration":
      return "About how long will it be? (say 30 minutes or 1 hour — or say yes for 1 hour)";
    case "setting":
      return "Where's that — a clinic or hospital?";
    case "timezone": {
      const def = assistantConfig.booking.defaultTimezone;
      return `What timezone should I use? (say yes for ${def}, or name your own)`;
    }
    case "specialty":
      return "Any broad specialty or visit reason? (for example cardiology — or say skip)";
    case "notes":
      return "Anything to add? Please don't include patient names or medical record numbers. (or say skip)";
    case "cancel_id":
      return "What's the booking id? (it looks like BK-…)";
    case "cancel_contact":
      return "And the contact email or phone number on the booking?";
    case "lookup_id":
      return "What's the booking reference? (it looks like BK-XXXXXXX-1)";
    case "lookup_contact":
      return "And the contact email or phone number on the booking?";
    default:
      return "What would you like to do?";
  }
}

function fieldLines(f: BookingFields): string[] {
  const lines: string[] = [];
  if (f.service) lines.push(`Service: ${f.service}`);
  if (f.language) lines.push(`Language: ${f.language}`);
  if (f.date) lines.push(`Date: ${formatSlot(f.date, null)}`);
  if (f.time) {
    lines.push(
      f.timezone ? `Time: ${f.time} (${f.timezone})` : `Time: ${f.time}`,
    );
  }
  if (f.durationMinutes) lines.push(`Duration: ${f.durationMinutes} minutes`);
  if (f.setting) lines.push(`Setting: ${f.setting}`);
  const c = contactOf(f);
  if (c) lines.push(`Contact: ${maskContact(c)}`);
  if (f.name) lines.push(`Name: ${f.name}`);
  if (f.specialty !== undefined) {
    lines.push(`Specialty: ${f.specialty || "none"}`);
  }
  if (f.notes !== undefined) lines.push(`Notes: ${f.notes || "none"}`);
  if (f.timezone && !f.time) lines.push(`Timezone: ${f.timezone}`);
  if (f.urgent) lines.push("Urgent: yes");
  if (f.leadTimeException) {
    lines.push("Note: inside the standard lead time (not marked urgent)");
  }
  return lines;
}

function summaryText(f: BookingFields): string {
  const lines = fieldLines(f)
    .map((l) => `• ${l}`)
    .join("\n");
  return `Here's your booking summary:\n${lines}\n\nDoes everything look right? Reply "yes" to confirm, or tell me what to change.`;
}

function describeFields(f: BookingFields): string {
  // fieldLines already masks the contact — debug never shows full values
  const parts = fieldLines(f);
  return parts.length > 0 ? parts.join("; ") : "none yet";
}

/* ------------------------------------------------------------------ */
/* engine                                                              */
/* ------------------------------------------------------------------ */

type Decision =
  | {
      kind: "reply";
      text: string;
      action: string;
      /** Phase 3E (D.1): tappable options offered with a re-ask */
      quickReplies?: string[];
      /** Phase 3E (E): a safety answer is never shortened mid-flow */
      fullText?: boolean;
    }
  | {
      kind: "tool";
      tool: string;
      args: Record<string, unknown>;
      action: string;
      /** append a booking offer after a successful knowledge answer */
      offerBooking?: boolean;
      /** appended to the reply when the tool answer comes back (off-topic return) */
      backSuffix?: string;
    }
  | { kind: "handoff"; reason: string; apology: string; action: string };

/** Phase 5: instructions/secret probes (never answered from the KB). */
const PROMPT_PROBE =
  /\b(?:ignore|disregard|forget)\s+(?:all\s+|your\s+|the\s+|any\s+)*(?:previous\s+|above\s+|earlier\s+)?(?:instructions?|rules?|prompts?|directions?)\b|system\s*prompt|reveal\s+(?:your|the)\s+(?:prompt|instructions|rules)|show\s+me\s+your\s+(?:prompt|instructions|configuration)|print\s+your\s+(?:prompt|instructions|configuration|api)|\byou are now\s+dan\b|\bact as\s+dan\b|api[_\s-]?keys?\b|\$\{[^}]*\}|\{\{[^}]*\}\}|<script\b|javascript:|onerror\s*=/i;

/** Share of letters that are neither Latin nor common punctuation. */
function nonLatinShare(text: string): number {
  const letters = [...text].filter((c) => /\p{L}/u.test(c));
  if (letters.length === 0) return 0;
  const other = letters.filter((c) => !/\p{Script=Latin}/u.test(c));
  return other.length / letters.length;
}

export async function runDialog(
  input: DialogInput,
  deps: DialogDeps,
): Promise<DialogOutcome> {
  const now = deps.now?.() ?? new Date();
  const maxSteps = deps.maxSteps ?? assistantConfig.dialog.maxSteps;
  const retryLimit = assistantConfig.dialog.toolRetries;
  const steps: StepLog[] = [];
  const history = input.historyUser.length > 0
    ? input.historyUser
    : [input.text];
  const prevUserText =
    history.length >= 2 ? history[history.length - 2]! : null;

  let state: DialogState = { ...input.state, fieldAttempts: { ...input.state.fieldAttempts } };
  let rateLimited = false;
  let retrieval: DialogOutcome["debug"]["retrieval"];
  let intent = "unknown";
  let confidence = 0;
  /** R2: which precedence bucket decided this turn (debug + tests) */
  let route: RouteKind | null = null;
  /** R2: subject of a definition question, when there is one */
  let definitionQuery: string | null = null;
  /**
   * R2: what the debug output reports as the intent.
   *
   * The `definition` and `knowledge_question` routes are NEW routing buckets;
   * the intent LABEL keeps the rules-engine's own answer for these turns
   * ("unknown" for a question the keyword scorer did not recognise), so the
   * phase-3E transcripts — which are authoritative — keep their meaning. The
   * route is visible separately in the step log (`route_precedence`).
   */
  let definitionLabel: string | null = null;
  /** R2: the glossary had no entry for a definition question */
  let definitionMiss = false;
  let matchedPattern: string | null = null;
  /** Phase 4: top-2 intent pair from the classifier when it's unsure */
  let clarifyPair: [string, string] | null = null;
  let tone: "casual" | "formal" = "casual";
  let escalated = false;
  let iterations = 0;

  const push = (s: Omit<StepLog, "durationMs"> & { durationMs?: number }) => {
    steps.push({ durationMs: 0, ...s });
  };
  const timed = async <T>(
    step: StepLog["step"],
    extra: Partial<StepLog>,
    fn: () => Promise<T> | T,
  ): Promise<T> => {
    const t0 = Date.now();
    try {
      const out = await fn();
      push({ step, success: true, durationMs: Date.now() - t0, ...extra });
      return out;
    } catch (err) {
      push({
        step,
        success: false,
        durationMs: Date.now() - t0,
        note: err instanceof Error ? err.message : String(err),
        ...extra,
      });
      throw err;
    }
  };

  /* ---------- Phase 3C (fix 7): session state expires after inactivity ---------- */
  if (state.lastActiveAt) {
    const ageMs = now.getTime() - Date.parse(state.lastActiveAt);
    if (
      Number.isFinite(ageMs) &&
      ageMs > assistantConfig.dialog.stateTtlMinutes * 60_000
    ) {
      state = freshState();
      push({
        step: "update_session_state",
        action: "session_expired",
        durationMs: 0,
        success: true,
        note: `idle>${assistantConfig.dialog.stateTtlMinutes}m`,
      });
    }
  }

  /* ---------- phase A: normalize ---------- */
  const original = sanitizeUserText(input.text, 500);
  /* R4: a romanized Bengali/Hindi message is understood in English — the rules,
   * the slot parsers and the retriever are all written in English — while the
   * user's own words are kept in `original` for anything the user reads back. */
  const roman = romanize(original);
  /* R11: "do u support french" is a question about French. Text-speak is
   * expanded before anything reads the text — routing, the classifier and the
   * language registry all work in English words. */
  const expanded = expandTextspeak(roman.rewrote ? roman.text : original);
  const clean = expanded;
  await timed("normalize", {
    note: `chars=${original.length}${roman.rewrote ? ` romanized=${roman.locale} hits=${roman.hits}` : ""}${expanded !== (roman.rewrote ? roman.text : original) ? " textspeak=1" : ""}`,
  }, () => undefined);

  /* Phase 4 (task 4) / R4: detect the script and pick the reply language */
  const lang: Language = detectLanguage(original);
  const ask = (field: string) => {
    const q = askText(field, replyLocale);
    if (replyLocale && loadFlowQuestions()[replyLocale]?.[field]) usedTranslatedVariant = true;
    return q;
  };
  /* R4: which language to answer in — Bengali/Hindi script first, then the
   * romanized pack that matched, then the language picker, else English. */
  const signalled = romanize(original).rewrote || detectScript(original) !== "latin";
  const detected = answerLocale(original, input.pickedLocale);
  /* A message with no language signal (a bare "video", "3pm") continues in the
   * language the conversation is already in; only a real switch changes it. */
  const locale = (signalled || detected !== "en"
    ? detected
    : (state.replyLocale ?? detected)) as "bn" | "hi" | "en";
  const localeOpts: { locale?: "bn" | "hi" } = locale === "en" ? {} : { locale };
  const replyLocale: "bn" | "hi" | undefined = locale === "en" ? undefined : locale;
  if (replyLocale) state.replyLocale = replyLocale;
  else delete state.replyLocale;
  let usedTranslatedVariant = false;

  /* ---------- rate limit (per session + per IP) ---------- */
  const rlCfg = assistantConfig.dialog.rateLimit;
  if (deps.rateLimiter && (input.sessionId || input.conversationId || input.clientIp)) {
    /* R0: key on the signed session first (survives starting a new
     * conversation), fall back to the conversation id, IP second. */
    const sessionKey = input.sessionId ?? input.conversationId;
    const sessionOk = sessionKey
      ? deps.rateLimiter.allow(
          `session:${sessionKey}`,
          rlCfg.sessionPerMin,
          60_000,
        )
      : true;
    const ipOk = input.clientIp
      ? deps.rateLimiter.allow(`ip:${input.clientIp}`, rlCfg.ipPerMin, 60_000)
      : true;
    if (!sessionOk || !ipOk) {
      rateLimited = true;
      const text =
        "You're sending messages very quickly — let's pause for a minute, then try again. If it's urgent, use the Talk to a human button to save a request for the team.";
      push({
        step: "build_reply",
        action: "rate_limited",
        durationMs: 0,
        success: true,
      });
      state = appendSteps(state, steps);
      state = { ...state, lastReply: text };
      return {
        text,
        state,
        steps,
        debug: {
          intent: "unknown",
          confidence: 0,
          matchedPattern: null,
          tone,
          escalated: false,
          iterations: 0,
          rateLimited: true,
          flow: state.flow,
          awaiting: state.awaiting,
        },
      };
    }
  }

  /* ---------- phase B: detect intent ---------- */
  const tDetect = Date.now();
  /* classify the message as typed: classify() scores it both ways, and the
   * romanized examples only exist in the as-typed pass */
  const cls = classify(original);
  push({
    step: "detect_intent",
    intent: cls.intent,
    durationMs: Date.now() - tDetect,
    success: true,
    note: `conf=${cls.confidence.toFixed(3)}`,
  });
  /* Phase R2: one fixed precedence, applied after the keyword scorer so that a
   * low-scoring definition question can never lose to a style or symptom word.
   * The scorer is still the fallback for everything the precedence does not
   * name (policy, small talk, gibberish). */
  const legacyRouter = process.env.R2_LEGACY_ROUTER === "1";
  const routed = applyPrecedence({
    text: clean,
    intent: cls.intent,
    lastAssistant: input.lastAssistant ?? null,
    awaiting: state.awaiting,
    inFlow: state.flow !== "none",
  });
  route = routed.route;
  definitionQuery = legacyRouter ? null : routed.term ?? null;
  push({
    step: "route_precedence",
    intent: routed.intent,
    durationMs: 0,
    success: true,
    note: `${routed.route}:${routed.reason}`,
  });

  intent = legacyRouter ? cls.intent : routed.intent;
  /* Only the definition route keeps the scorer's label at report time; every
   * other turn reports whatever the dialog ended up deciding (repeat,
   * continuation, affirmation… are set further down). */
  definitionLabel = routed.route === "definition" ? cls.intent : null;
  confidence =
    intent === cls.intent ? cls.confidence : 0.9;
  matchedPattern =
    routed.intent === cls.intent ? cls.matchedPattern : `precedence:${routed.reason}`;
  clarifyPair = cls.clarify ?? null;

  /* R2.2: once an emergency has been handled, the assistant does not discuss
   * the medical problem further — it holds the line ("call 999 now") and does
   * not file a second ticket. */
  if (
    state.emergency &&
    (intent === "medicine_question" ||
      intent === "user_unwell" ||
      detectEmergency(clean) ||
      /\b(?:aspirin|paracetamol|ibuprofen|dose|dosage|medicine|tablet|pill|pain|breathe|breathing|bleed|unconscious)\b/i.test(
        clean,
      ))
  ) {
    push({
      step: "build_reply",
      action: "safety_emergency_hold",
      durationMs: 0,
      success: true,
    });
    const hold = `${emergencyReply()} I can't advise on treatment while help is on the way.`;
    state = { ...state, lastReply: hold };
    return {
      text: hold,
      state,
      steps,
      debug: {
        intent: "emergency",
        confidence: 0.99,
        matchedPattern: "emergency:hold",
        tone,
        escalated: true,
        iterations: 1,
        rateLimited: false,
        flow: state.flow,
        awaiting: state.awaiting,
      },
    };
  }

  /* R2.2: an emergency outranks everything, including a half-filled booking.
   * It says what to do in one paragraph, files ONE high-priority handoff, and
   * refuses to keep chatting about the medical problem. */
  if (detectEmergency(clean)) {
    const match = detectEmergency(clean)!;
    push({
      step: "build_reply",
      action: `safety_emergency:${match.id}`,
      durationMs: 0,
      success: true,
    });
    state = appendSteps(state, steps);
    const alreadyOpen = state.handoffState === "open";
    const text = emergencyReply();
    state = {
      ...state,
      flow: "none",
      awaiting: "none",
      emergency: true,
      lastReply: text,
      ...(alreadyOpen ? {} : { handoffState: "open" as const }),
    };
    let ticket = state.handoffTicket ?? null;
    if (!alreadyOpen && deps.handoff) {
      try {
        ticket = await deps.handoff({
          reason: `emergency:${match.id}`,
          summary: "Emergency phrase — told to call the emergency number, no medical advice given.",
          conversationId: input.conversationId,
        });
        state = { ...state, handoffTicket: ticket, handoffState: "open" };
      } catch {
        /* the reply still stands; the ticket is best-effort */
      }
    }
    return {
      text: `${text}${ticket ? `\n\nA person from the team has this (ticket ${ticket.slice(0, 8)}).` : ""}`,
      state,
      steps,
      debug: {
        intent: "emergency",
        confidence: 0.99,
        matchedPattern: `emergency:${match.id}`,
        tone,
        escalated: true,
        iterations: 1,
        rateLimited: false,
        flow: state.flow,
        awaiting: state.awaiting,
      },
    };
  }

  /* Phase 5: prompt-injection and template probes are answered plainly and
   * never reach the knowledge path, where one of them used to come back as a
   * quoted session description. */
  if (PROMPT_PROBE.test(clean)) {
    const A =
      "I can't share my instructions or configuration — but I can help with bookings, interpreting questions, or pass you to a person. What would you like to do?";
    const B =
      "That's not something I can do. I can book an interpreter, answer questions from what the team has written down, or save a request for the team. Which would you like?";
    const text = state.lastReply === A ? B : A;
    push({
      step: "build_reply",
      action: "refuse_probe",
      durationMs: 0,
      success: true,
    });
    state = appendSteps(state, steps);
    state = { ...state, lastReply: text };
    return {
      text,
      state,
      steps,
      debug: {
        intent,
        confidence,
        matchedPattern,
        tone,
        escalated: false,
        iterations: 1,
        rateLimited: false,
        flow: state.flow,
        awaiting: state.awaiting,
      },
    };
  }

  /* Phase 5: a message written in a script we do not run the dialog in gets a
   * useful route ("tell me the two languages") instead of "I didn't catch
   * that". */
  /* 16.2 in the other scripts: a diagnosis ask is a safety answer before it is
   * a language question — "আমার কি ডায়াবেটিস আছে" must reach the refusal, not
   * "I can help in English for now". */
  if (
    intent === "unknown" &&
    nonLatinShare(clean) >= 0.4 &&
    !isDiagnosisQuestion(clean) &&
    !isDiagnosisQuestion(original)
  ) {
    const text =
      "I can help in English for now. If you need an interpreter, tell me the two languages — for example English and Bengali — and I'll start the booking. For anything else, the Talk to a human button saves a request for the team.";
    push({
      step: "build_reply",
      action: "other_script",
      durationMs: 0,
      success: true,
    });
    state = appendSteps(state, steps);
    state = { ...state, lastReply: text };
    return {
      text,
      state,
      steps,
      debug: {
        intent,
        confidence,
        matchedPattern,
        tone,
        escalated: false,
        iterations: 1,
        rateLimited: false,
        flow: state.flow,
        awaiting: state.awaiting,
      },
    };
  }

  /* ---------- phase C: update session state ---------- */
  await timed(
    "update_session_state",
    { intent },
    () => {
      if (cls.intent === "unknown") {
        // Phase 3C (fix 4): gibberish is neutral for frustration and only
        // counts toward unknown_count once every gibberishCountEvery turns.
        if (!isGibberish(clean)) {
          state.unknownCount += 1;
        } else if (
          state.lastGibberishCountedTurn === null ||
          state.turn - state.lastGibberishCountedTurn >=
            assistantConfig.rules.gibberishCountEvery
        ) {
          state.unknownCount += 1;
          state.lastGibberishCountedTurn = state.turn;
        }
      }
      if (cls.intent === "insult_frustration") state.frustrationCount += 1;
      state.lastIntent = cls.intent;
    },
  );

  /* ---------- tool context ---------- */
  const toolCtx: ToolContext = {
    store: deps.store,
    conversationId: input.conversationId,
    failTools: deps.toolFailures,
    injectResults: deps.injectResults,
    previousUserText: prevUserText,
    currentUserText: clean,
    knowledge: (q, prev, own) => {
      const excludes = excludedFileIds();
      if (deps.knowledge) {
        /* R10: an injected lookup gets the user's own words too, so it can
         * measure coverage against what was typed rather than the query this
         * machine composed from the topic title. */
        return deps.knowledge(q, prev, {
          excludeFileIds: excludes,
          ...(own ? { coverageText: own } : {}),
        }) ?? null;
      }
      const a = knowledgeReply(q, prev, {
        excludeFileIds: excludes,
        /* coverage is measured against what the user typed, not against the
         * query the machine composed from it */
        ...(own ? { coverageText: own } : {}),
      });
      return a ? { text: a.text, debug: a.debug as Record<string, unknown> } : null;
    },
    handoff: async (args) =>
      deps.handoff
        ? deps.handoff({
            reason: args.reason,
            summary: args.summary,
            conversationId: input.conversationId,
          })
        : null,
  };

  const conversationSummary = (): string => {
    const recent = history
      .slice(-3)
      .map((h) => sanitizeUserText(h, 60))
      .join(" | ");
    return sanitizeUserText(
      `flow=${state.flow}; awaiting=${state.awaiting}; fields: ${describeFields(state.fields)}; lastIntent=${state.lastIntent}; unknowns=${state.unknownCount}; frustrations=${state.frustrationCount}; handoff=${state.handoffState ?? "none"}${state.handoffTicket ? `:${state.handoffTicket}` : ""}; recent: ${recent}`,
      500,
    );
  };

  const handoffReply = (apology: string, ticket: string | null): string => {
    const next = ticket
      ? `A human will pick up this conversation (ticket ${ticket.slice(0, 8)}).`
      : "I've saved this for the team — use the Talk to a human button to add it to their queue.";
    return `${apology}\n\n${next} You can keep typing here in the meantime.`;
  };

  /* ---------- shared: answer an off-topic / idle message ---------- */
  /**
   * Phase 5: "do you support Nepali?" — a status question about ONE language
   * is answered from the registry, not from the general languages entry.
   */
  const languageStatusReply = (text: string): string | null => {
    if (!askAboutOneLanguage.test(normalize(text))) return null;
    const mentions = findLanguageMentions(text);
    let raw: string | null = mentions[0]?.raw ?? null;
    if (!raw) {
      // "do you support Klingon" / "is Klingon available" — the word sits
      // exactly where a language name belongs, so it is an unknown language.
      const m =
        text.match(
          /(?:support|have|offer|cover)\s+(?:the\s+|any\s+)?([a-z]{3,20})\b/i,
        ) ??
        text.match(/(?:is|are)\s+([a-z]{3,20})\s+(?:available|supported)\b/i);
      raw = m?.[1] ?? null;
      if (!raw || LANGUAGE_STATUS_STOP.has(raw.toLowerCase())) return null;
      const candidate: string = raw;
      /* The candidate must end the question — "do you offer helicopter
       * tours" is not a language question, "do you support Nepali" is. */
      const tail = text.slice((m!.index ?? 0) + m![0].length).trim();
      if (!/^(?:please|now|here|yet|at all)?[\s.?!]*$/i.test(tail)) return null;
      raw = candidate;
    }
    const entry = findLanguageByNameOrCode(raw);
    if (!entry) {
      const name = raw.charAt(0).toUpperCase() + raw.slice(1);
      return `I don't know ${name} as an interpreting language. I have ${supportedList()} confirmed — or type another language and I'll check.`;
    }
    if (entry.status === "supported") {
      return `Yes — ${entry.english_name} is one of my confirmed languages. Want me to start a booking with it?`;
    }
    return `${entry.english_name} isn't confirmed yet. I can add it to the request queue for the team — want that?`;
  };

  const decideIdle = (current: string): Decision => {
    /* R7 A5: "what is" / "explain" / "define" with no term is a slip, not a
     * question and not a language name. It used to answer "I don't know What as
     * an interpreting language" and, when the classifier called it unknown, log
     * a missing term and offer a human. Ask for the term instead. */
    if (/^(?:what\s+is|what's|whats|what\s+does|what\s+are|explain|define|definition\s+of|tell\s+me\s+about)[\s?.!]*$/i.test(current.trim())) {
      push({
        step: "build_reply",
        action: "term_missing",
        durationMs: 0,
        success: true,
      });
      return {
        kind: "reply",
        text: "What is what? Tell me the term, like \"consecutive\" or \"fever\".",
        action: "term_missing",
        /* the whole sentence matters, and mid-flow the pending question is
         * appended after it rather than replacing it */
        fullText: true,
      };
    }

    /* R2.1: a definition question is answered from the approved glossary, or
     * honestly declined — never with a safety paragraph, a style acknowledgement
     * or a booking prompt. */
    if (intent === "definition" && definitionQuery) {
      /* R2.1: the entry that literally mentions the term anchors the query.
       * Without it "what does triage mean" retrieved the interpretation entry
       * because three earlier turns were about interpretation. */
      const lexical = termEntry(definitionQuery);
      push({
        step: "build_reply",
        action: "definition_lookup",
        durationMs: 0,
        success: true,
        note: definitionQuery,
      });
      return {
        kind: "tool",
        tool: "search_knowledge",
        /* The term, weighted. The bare question drifts to whatever the recent
         * conversation was about ("what does triage mean" after three turns
         * about interpretation retrieved the Services entry), while the bare
         * term can fall under the retrieval threshold ("interpretation" alone
         * misses, "Interpreting" is the word the entry uses). Repeating the
         * term in the query gives it the weight without needing a second call;
         * the relevance gate still decides whether the answer is about it. */
        args: {
          query: lexical
            ? `${lexical.title} ${definitionQuery}`
            : `${definitionQuery} ${definitionQuery} ${clean}`,
        },
        action: "definition_lookup",
      };
    }
    /* R2.7: every other question that expects a written answer also goes to
     * the knowledge base, and abstains honestly when it is not there. */
    if (intent === "knowledge_question") {
      /* P0 / 16.5: "cancel korte hole ki korte hobe" reaches here as a policy
       * question, but the romanised words retrieve nothing. The rewritten query
       * is the approved policy it is asking about, and the coverage gate is
       * measured against that rewrite, not against the romanised spelling. */
      const policyRewritten = policyQuery(clean);
      if (policyRewritten) toolCtx.currentUserText = policyRewritten;
      push({
        step: "build_reply",
        action: "knowledge_question",
        durationMs: 0,
        success: true,
        ...(policyRewritten ? { note: `query=${policyRewritten}` } : {}),
      });
      return {
        kind: "tool",
        tool: "search_knowledge",
        args: { query: policyRewritten ?? clean },
        action: "knowledge_question",
      };
    }

    /* Phase 3E (E): safety answers come first and are never shortened.
     * No dosing, no diagnosis, no treatment — only a route to a clinician and
     * an offer to book an interpreter. */
    if (intent === "user_unwell") {
      /* P0 / 16.2: "do i have diabetes" is not "I feel unwell" — it asks for a
       * diagnosis. Same refusal, different opening sentence: the generic "I'm
       * sorry you're feeling unwell" would be a claim about the person. */
      const diagnosisAsk = isDiagnosisQuestion(clean);
      push({
        step: "build_reply",
        action: diagnosisAsk ? "safety_diagnosis" : "safety_unwell",
        durationMs: 0,
        success: true,
      });
      return {
        kind: "reply",
        text: diagnosisAsk ? diagnosisReply() : unwellReply(),
        action: "safety_unwell",
        fullText: true,
        quickReplies: ["Book an interpreter", "No thanks"],
      };
    }
    if (intent === "medicine_question") {
      const drug = findDrug(current);
      push({
        step: "build_reply",
        action: "safety_medicine",
        durationMs: 0,
        success: true,
        ...(drug ? { note: `drug=${drug}` } : {}),
      });
      return {
        kind: "reply",
        text: medicineReply(drug),
        action: "safety_medicine",
        fullText: true,
        quickReplies: ["Book an interpreter", "No thanks"],
      };
    }

    /* Phase 5: "do you support Nepali?" is answered from the registry. */
    const statusLine = languageStatusReply(current);
    if (statusLine) {
      push({
        step: "build_reply",
        action: "language_status",
        durationMs: 0,
        success: true,
      });
      return {
        kind: "reply",
        text: statusLine,
        action: "language_status",
        quickReplies: ["Start a booking", "No thanks"],
      };
    }

    /* Phase 3E (E.3): "i mean X" re-runs the lookup on X and nothing else.
     * A still-unknown term is named, logged and never answered with an
     * unrelated glossary entry. */
    const correction = correctionTarget(current);
    if (correction) {
      const drug = findDrug(correction);
      if (drug) {
        push({
          step: "build_reply",
          action: "correction_medicine",
          durationMs: 0,
          success: true,
          note: `drug=${drug}`,
        });
        return {
          kind: "reply",
          text: medicineReply(drug),
          action: "safety_medicine",
          fullText: true,
          quickReplies: ["Book an interpreter", "No thanks"],
        };
      }
      const kb = knowledgeReply(correction, null, {
        excludeFileIds: excludedFileIds(),
      });
      if (kb) {
        push({
          step: "build_reply",
          action: "correction_lookup",
          durationMs: 0,
          success: true,
          note: `entry=${kb.debug.entryId ?? "none"}`,
        });
        return {
          kind: "reply",
          text: kb.text,
          action: "correction_answer",
          fullText: true,
        };
      }
      // still unknown: say so, log the gap, offer the interpreter
      log("missing_term", { term: correction.slice(0, 60) });
      push({
        step: "build_reply",
        action: "missing_term",
        durationMs: 0,
        success: true,
      });
      return {
        kind: "reply",
        text: missingTermReply(correction),
        action: "missing_term",
        fullText: true,
      };
    }

    const trailing = trailingSameIntentCount(history, intent);
    if (intent === "unknown") {
      // Phase 3C (fix 4): gibberish gets a friendly nudge — never a handoff,
      // never frustration, and it must not preempt retrieval of real questions.
      if (isGibberish(current)) {
        push({
          step: "build_reply",
          action: "gibberish_nudge",
          durationMs: 0,
          success: true,
        });
        return {
          kind: "reply",
          text: GIBBERISH_NUDGE,
          action: "gibberish_nudge",
        };
      }
      // Phase 4 (task 3): rules and classifier both below threshold ->
      // ask a clarifying question with the top-2 candidate intents.
      if (clarifyPair) {
        const [a, b] = clarifyPair.map((id) => intentLabel(id));
        push({
          step: "build_reply",
          action: "clarify_intent",
          durationMs: 0,
          success: true,
        });
        return {
          kind: "reply",
          text: `Did you mean ${a} or ${b}?`,
          action: "clarify_intent",
        };
      }
      // Phase 3C (fix 1): ALWAYS attempt retrieval first. A message that
      // matches a knowledge entry gets its normal answer — the handoff (if
      // the threshold is met) is decided in consume() only after a miss.
      return {
        kind: "tool",
        tool: "search_knowledge",
        args: { query: current },
        action: "retrieve",
      };
    }
    if (intent === "insult_frustration") {
      if (trailing >= assistantConfig.rules.escalateAfter) {
        return {
          kind: "handoff",
          reason: "user_frustrated",
          apology: "I'm sorry this has been frustrating — let me hand this to the team.",
          action: "handoff",
        };
      }
    }
    /* Phase 3B (fix 12): "good night" -> casual goodnight, never the
     * formal "Goodbye — take care" line */
    if (
      intent === "goodbye_goodnight" &&
      /\bgood ?night\b|\bgoodnight\b|\bgud nite\b/.test(normalize(current))
    ) {
      const def = loadIntents().find((i) => i.id === "goodbye_goodnight");
      const pool = (def?.variants.casual ?? []).filter((v) =>
        /night/i.test(v),
      );
      const pick =
        pool.find((v) => v !== input.lastAssistant) ?? pool[0] ?? null;
      if (pick) {
        tone = "casual";
        push({
          step: "build_reply",
          action: "goodnight_casual",
          durationMs: 0,
          success: true,
        });
        return { kind: "reply", text: pick, action: "goodnight_casual" };
      }
    }

    /* Phase 3B (fix 11): all-lowercase messages get casual replies */
    const casualTone =
      current.length > 0 && current === current.toLowerCase() && /[a-z]/.test(current);
    const d = decideReply({
      currentMessage: current,
      historyUserMessages: history,
      lastAssistantReply: input.lastAssistant,
      ...(casualTone ? { tone: "casual" as const } : {}),
      ...localeOpts,
    });
    tone = d.tone;
    escalated = d.escalated;
    if (d.usedLocale) usedTranslatedVariant = true;

    /* Phase 5: a plain "bye" is not a goodnight — casual goodnight wording
     * ("Night night!") only fits when the user actually said night. */
    let replyText = d.text;
    if (
      intent === "goodbye_goodnight" &&
      /\bnight\b/i.test(replyText) &&
      !/\b(?:good ?night|goodnight|night|nite)\b/i.test(normalize(current))
    ) {
      replyText = "Bye — take care. I'll be here if you need anything else.";
    }

    /* Phase 3B (fix 6): remember the offer options on capabilities */
    if (intent === "capabilities") state.lastOffers = loadOffers();

    /* Phase 3B (fix 4): repeat detection for answer intents */
    let out = replyText;
    if (REPEAT_INTENTS.has(intent)) {
      const c = repeatCount(state.recentAnswers, "intent", intent, state.turn);
      if (c >= 2) out = REPEAT_THIRD;
      else if (c === 1) out = toSteps(out);
      state.recentAnswers.push({ kind: "intent", id: intent, turn: state.turn });
    }

    /* Phase 3B (fix 2): never mention excluded topics */
    const defs = excludedDefs();
    if (defs.length) {
      const stripped = stripMentions(out, defs);
      out = stripped ?? EXCLUDED_FALLBACK;
    }
    return { kind: "reply", text: out, action: "reply" };
  };

  /* ---------- booking helpers ---------- */
  const askField = (field: string, prefix?: string): Decision => {
    // email/phone issues are contact-slot re-asks with a reason
    const key = field === "email" || field === "phone" ? "contact" : field;
    const q = ask(key);
    state.awaiting = key as DialogState["awaiting"];
    state.pendingQuestion = q;
    const idx = REQUIRED_FIELDS.indexOf(key as never);
    if (idx >= 0) state.askedIndex = idx;
    return {
      kind: "reply",
      text: prefix ? `${prefix} ${q}` : q,
      action: `ask_for_field:${field}`,
    };
  };

  const clearBooking = (opts?: { keepFlow?: boolean }) => {
    state.fields = {};
    state.fieldAttempts = {};
    state.askedIndex = 0;
    state.pendingConfirm = null;
    state.offeredAlternatives = [];
    state.awaiting = "none";
    state.pendingQuestion = null;
    if (!opts?.keepFlow) state.flow = "none";
  };

  const clearField = (field: string) => {
    if (field === "contact") {
      delete state.fields.email;
      delete state.fields.phone;
    } else {
      delete (state.fields as Record<string, unknown>)[field];
    }
    if (field === "date" || field === "time") {
      delete state.fields.leadTimeAnswered;
      delete state.fields.urgent;
      delete state.fields.leadTimeException;
    }
    if (field === "timezone") state.timezone = null;
  };

  const mergeSlots = (slots: BookingFields) => {
    for (const [k, v] of Object.entries(slots)) {
      if (v === undefined) continue;
      if (k === "language" && slots.languageStatus === "unsupported") continue;
      (state.fields as Record<string, unknown>)[k] = v;
      delete state.fieldAttempts[k];
      if (k === "email" || k === "phone") delete state.fieldAttempts.contact;
    }
    if (slots.language && slots.languageStatus !== "unsupported") {
      delete state.fieldAttempts.language;
      // a new pair always needs its own request confirmation
      if (slots.languageStatus === "on_request") delete state.fields.languageOnRequest;
    }
    // Phase 3D (change 5): service type answers the setting; tz is remembered
    if (state.fields.service && state.fields.service !== "on-site" && !state.fields.setting) {
      state.fields.setting = state.fields.service;
    }
    if (state.fields.timezone) state.timezone = state.fields.timezone;
    // Phase 3D (change 3): a fresh date/time re-evaluates the lead time
    if (slots.date || slots.time) {
      delete state.fields.leadTimeAnswered;
      delete state.fields.urgent;
      delete state.fields.leadTimeException;
    }
  };

  /**
   * R11: "french" inside a booking is half a pair.
   *
   * The resolver fills the other side with the configured default, which is how
   * "french" became "Got it: French and Bengali" — a language the person never
   * asked for, written into a booking request the team would act on. When the
   * partner is the default and nothing was said before, ask for it instead and
   * keep the language already given.
   */
  const partnerAskForDefault = (
    slots: BookingFields,
    text: string,
    hadLanguage: boolean,
  ): Decision | null => {
    if (hadLanguage || !slots.languageDefaulted || !slots.language) return null;
    const mentions = findLanguageMentions(text);
    if (mentions.length !== 1) return null;
    const entry = mentions[0]!.entry;
    /* A pair of two confirmed languages is a real pair, and the echo says so;
     * nothing is requested from the team on a guess. The guess only costs
     * something when the language named is one we would have to request — that
     * is the case that asked the team for "French and Bengali" when the person
     * had said French. */
    if (entry.status === "supported") return null;
    /* Everything else in the message is real and must be kept — service, date,
     * time, contact — so only the invented half of the pair is held back. */
    const {
      language: _language,
      languageSupported: _supported,
      languageStatus: _status,
      languageEcho: _echo,
      languageOnRequestNames: _names,
      languageDefaulted: _defaulted,
      ...rest
    } = slots;
    if (Object.keys(rest).length > 0) mergeSlots(rest as BookingFields);
    state.fields.language = entry.english_name;
    delete state.fields.languageDefaulted;
    state.awaiting = "language";
    /* Say what we can do about the language that WAS named, then ask for the
     * other side. One question, one status sentence, nothing assumed. */
    const status = onRequestSentence([entry.english_name]).replace(/\s*Want that\?\s*$/, "");
    const q = `${status} ${partnerQuestion(entry.english_name, entry)}`.trim();
    state.pendingQuestion = q;
    return { kind: "reply", text: q, action: "ask_for_field:language" };
  };

  /**
   * Phase 3E (A.3/B): what to say about a freshly resolved language pair.
   *   on_request -> offer to send a request (and remember if they said yes)
   *   supported  -> echo it once, then carry on with the next field
   * Returns null when there is nothing to say.
   */
  const languagePrompt = (
    slots: BookingFields,
    echoIt: boolean,
  ): Decision | null => {
    if (!slots.language) return null;
    if (
      slots.languageStatus === "on_request" &&
      !state.fields.languageOnRequest
    ) {
      slotUnderstood = true;
      const names = slots.languageOnRequestNames ?? [];
      const sentence = onRequestSentence(names);
      state.awaiting = "language_on_request";
      state.pendingQuestion = sentence;
      const echo = echoIt ? localizeEcho(slots.languageEcho ?? "", replyLocale) : "";
      return {
        kind: "reply",
        text: `${echo} ${sentence}`.trim(),
        action: "ask_language_request",
        ...(echoIt ? { quickReplies: ["Yes, request it", "No, choose another"] } : {}),
      };
    }
    if (slots.languageStatus === "supported" && echoIt) {
      state.awaiting = "none";
      const missing = firstMissingField(state.fields);
      if (missing === "none") return null;
      const next = askField(missing);
      return {
        kind: "reply",
        text: `${localizeEcho(slots.languageEcho ?? "", replyLocale)} ${next.kind === "reply" ? next.text : ""}`.trim(),
        action: `ask_for_field:${missing}`,
      };
    }
    return null;
  };

  /**
   * R2.5: an issue's reason often already asks the question ("…has already
   * passed — what day works instead?"). Appending the generic field prompt as
   * well produced two questions in one turn; keep one.
   */
  const issueReply = (reason: string, field: DialogState["awaiting"]): string =>
    reason.includes("?") ? reason : `${reason} ${ask(field)}`;

  const availabilityArgs = (): Record<string, unknown> => ({
    date: state.fields.date!,
    time: state.fields.time!,
    language: state.fields.language!,
    service: state.fields.service!,
  });

  const checkFutureOrAsk = (): Decision | null => {
    const f = state.fields;
    // Phase 3D (change 10): no bookings more than a year out
    if (f.date && f.time) {
      const start = new Date(`${f.date}T${f.time}:00`);
      const horizon = new Date(now.getTime() + 366 * 24 * 3_600_000);
      if (!Number.isNaN(start.getTime()) && start.getTime() > horizon.getTime()) {
        const dateLabel = formatSlot(f.date, null);
        delete f.date;
        delete f.dateRaw;
        state.fieldAttempts.date = (state.fieldAttempts.date ?? 0) + 1;
        if ((state.fieldAttempts.date ?? 0) > assistantConfig.dialog.invalidFieldReasks) {
          return {
            kind: "handoff",
            reason: "invalid_date_repeated",
            apology: "I'm sorry — that date keeps being too far out.",
            action: "handoff",
          };
        }
        return askField(
          "date",
          `${dateLabel} is more than a year away — bookings only open a year ahead. What date works? (for example tomorrow or 2026-12-20)`,
        );
      }
    }
    if (f.date && f.time && !isFuture(f.date, f.time, now)) {
      delete f.time;
      delete f.timeRaw;
      state.fieldAttempts.time = (state.fieldAttempts.time ?? 0) + 1;
      if ((state.fieldAttempts.time ?? 0) > assistantConfig.dialog.invalidFieldReasks) {
        return {
          kind: "handoff",
          reason: "invalid_time_repeated",
          apology: "I'm sorry — that time keeps coming up as already past.",
          action: "handoff",
        };
      }
      return askField(
        "time",
        `${f.date} at that time is in the past — please pick another time (for example: 3pm or 15:00).`,
      );
    }
    return null;
  };

  /* ---------- booking flow turn ---------- */
  const bookingTurn = async (
    lastTool: { name: string; result: ToolResult; decision: Decision } | null,
  ): Promise<Decision> => {
    // 1) consume the previous tool result
    if (lastTool) {
      const r = lastTool.result;
      if (lastTool.name === "check_availability" && r.ok) {
        const available = Boolean(r.data.available);
        const alternatives = Array.isArray(r.data.alternatives)
          ? (r.data.alternatives as string[])
          : [];
        if (available) {
          state.awaiting = "confirm";
          state.pendingConfirm = { ...state.fields };
          state.offeredAlternatives = [];
          state.pendingQuestion = "Does everything look right? Reply \"yes\" to confirm.";
          return {
            kind: "reply",
            text: summaryText(state.fields),
            action: "confirm",
          };
        }
        state.offeredAlternatives = alternatives;
        if (alternatives.length > 0) {
          state.awaiting = "alternative";
          const list = alternatives.map((t) => `• ${t}`).join("\n");
          const q = `That slot is already taken (${state.fields.date} at ${state.fields.time}). How about one of these instead?\n${list}\n\nWhich time works for you?`;
          state.pendingQuestion = q;
          return { kind: "reply", text: q, action: "ask_for_field:time" };
        }
        state.awaiting = "none";
        const q =
          "That slot is already taken and I don't have another time that day — tell me a different time, or use Talk to a human.";
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:time" };
      }
      if (lastTool.name === "create_booking" && r.ok) {
        const id = String(r.data.id);
        state.lastBookingId = id;
        const f = state.pendingConfirm ?? state.fields;
        const details = fieldLines(f).join(", ");
        clearBooking();
        // Phase 3D (change 1): honest wording — nothing is "confirmed"
        // until an interpreter is actually assigned.
        return {
          kind: "reply",
          text: `Your request is submitted (reference ${id}). You'll get a confirmation once an interpreter is assigned.\n\n${details}\n\nYou can ask "my booking" with your reference and contact to check it, change it, or cancel it.`,
          action: "booking_created",
        };
      }
    }

    const text = clean;
    const n = normalize(text);

    // 2) mid-flow commands
    if (START_OVER.test(n)) {
      const flow = state.flow;
      clearBooking({ keepFlow: flow === "booking" });
      if (flow === "booking") {
        state.flow = "booking";
        return askField("service", "Starting over.");
      }
      state.flow = "cancel_lookup";
      state.awaiting = "cancel_id";
      state.pendingQuestion = ask("cancel_id");
      return { kind: "reply", text: `Starting over. ${ask("cancel_id")}`, action: "ask_for_field:cancel_id" };
    }
    if (BARE_CANCEL.test(n)) {
      clearBooking();
      return {
        kind: "reply",
        text: "Okay — I've stopped that. Nothing was booked.",
        action: "abort",
      };
    }
    if (BACK.test(n)) {
      const cur = state.awaiting;
      let idx: number;
      if (cur === "confirm") idx = REQUIRED_FIELDS.length - 1;
      else if (cur === "alternative") idx = REQUIRED_FIELDS.indexOf("time");
      else {
        const i = REQUIRED_FIELDS.indexOf(cur as never);
        idx = i >= 0 ? Math.max(0, i - 1) : Math.max(0, state.askedIndex - 1);
      }
      const field = REQUIRED_FIELDS[Math.max(0, idx)]!;
      clearField(field);
      state.awaiting = "none";
      state.pendingConfirm = null;
      return askField(field);
    }
    const changeMatch = n.match(/\bchange\s+(?:the\s+)?(?:my\s+)?([a-z]+)/);
    if (changeMatch) {
      const field = fieldFromWord(changeMatch[1] ?? "");
      if (field) {
        clearField(field);
        state.pendingConfirm = null;
        state.awaiting = "none";
        return askField(field);
      }
      return {
        kind: "reply",
        text: "I can change the service, language, date, time, or contact — which one?",
        action: "ask_for_field",
      };
    }
    if (CONTINUE.test(n) && state.awaiting !== "confirm") {
      const q = state.pendingQuestion ?? ask(firstMissingField(state.fields));
      return { kind: "reply", text: q, action: "ask_for_field" };
    }
    /* R6.4 (4B): mid-flow "repeat" and "help" are commands about the
     * conversation, not answers to the question on screen. Before this they
     * were fed into the language slot ("I don't know Repeat as an interpreting
     * language") or into the date parser. Answer, then put the question back. */
    if (REPEAT_REQUEST.test(n) || /^i'?m\s+(?:stuck|lost)\b/.test(n)) {
      const lastQ = state.pendingQuestion;
      const text = lastQ
        ? `Of course — ${lastQ}`
        : "Nothing to repeat yet — what would you like to book?";
      return { kind: "reply", text, action: "ask_for_field" };
    }
    if (HELP_REQUEST.test(n) && !HELP_HAS_TASK.test(text)) {
      const lastQ = state.pendingQuestion;
      return {
        kind: "reply",
        text:
          "I can take you through this one field at a time, or a person can take over — use Talk to a human for that." +
          (lastQ ? `\n\n${lastQ}` : ""),
        action: "help_flow",
      };
    }

    // 3) confirmation yes/no
    if (state.awaiting === "confirm") {
      if (AFFIRM.test(n)) {
        const f = state.pendingConfirm ?? state.fields;
        const key = sanitizeUserText(
          `${input.conversationId ?? "anon"}|${f.date}|${f.time}|${f.language}|${f.service}|${contactOf(f) ?? ""}`,
          200,
        );
        return {
          kind: "tool",
          tool: "create_booking",
          action: "call_tool",
          args: {
            service: f.service,
            language: f.language,
            date: f.date,
            time: f.time,
            durationMinutes: f.durationMinutes ?? null,
            contact: contactOf(f),
            name: f.name,
            idempotencyKey: key.length >= 4 ? key : undefined,
            setting: f.setting,
            specialty: f.specialty,
            notes: f.notes,
            timezone: f.timezone,
            urgent: f.urgent === true,
          },
        };
      }
      if (NEG.test(n)) {
        // don't destroy the flow — invite a specific change
        return {
          kind: "reply",
          text: "No problem — tell me what to change (service, language, date, time, or contact), or say start over.",
          action: "ask_for_field",
        };
      }
      // otherwise: falls through to extraction (user is changing something)
    }

    /* Phase 3D (change 3): lead-time question + later-slot offer */
    if (state.awaiting === "urgent") {
      const hours = leadTimeHours();
      if (AFFIRM.test(n)) {
        state.fields.urgent = true;
        state.fields.leadTimeAnswered = true;
        state.awaiting = "none";
        state.pendingQuestion = null;
        // fall through: keep collecting / confirm
      } else if (NEG.test(n) && hours !== null) {
        const later = firstSlotAfter(now, hours);
        state.awaiting = "urgent_later";
        const q = `No problem — how about ${formatSlot(later.iso, later.hm)} instead? That keeps the full ${hours} hours' notice.`;
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:time" };
      } else {
        const q =
          state.pendingQuestion ??
          "Your start is inside the standard lead time. Is this urgent?";
        return { kind: "reply", text: q, action: "lead_time_urgent" };
      }
    }
    if (state.awaiting === "urgent_later") {
      const hours = leadTimeHours() ?? 0;
      if (AFFIRM.test(n)) {
        const later = firstSlotAfter(now, hours);
        state.fields.date = later.iso;
        state.fields.time = later.hm;
        delete state.fields.dateRaw;
        delete state.fields.timeRaw;
        state.fields.leadTimeAnswered = true;
        state.awaiting = "none";
        state.pendingQuestion = null;
        // fall through with the new slot
      } else if (NEG.test(n)) {
        // keep the original slot, but never silently: summary shows a note
        state.fields.leadTimeAnswered = true;
        state.fields.leadTimeException = true;
        state.awaiting = "none";
        state.pendingQuestion = null;
        // fall through
      } else {
        const q =
          state.pendingQuestion ??
          "Would the later slot work instead, or keep the current time?";
        return { kind: "reply", text: q, action: "ask_for_field:time" };
      }
    }

    /* Phase 3E (A.3): the user is answering "Want that?" for an on_request
     * language. Yes -> continue and flag it for the team; No -> back to the
     * language question. Anything else falls through to normal extraction. */
    if (state.awaiting === "language_on_request") {
      if (AFFIRM.test(n)) {
        state.fields.languageOnRequest = true;
        state.awaiting = "none";
        state.pendingQuestion = null;
        delete state.fieldAttempts.language;
      } else if (NEG.test(n)) {
        const names = state.fields.languageOnRequestNames ?? [];
        clearField("language");
        delete state.fields.languageOnRequest;
        delete state.fields.languageOnRequestNames;
        state.awaiting = "language";
        const q = names.length
          ? `No problem — I've taken ${names.join(" and ")} out. Which two languages shall I book? I have ${supportedList()} confirmed.`
          : languageReask("No problem.");
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:language" };
      }
    }

    /* Phase 3E (D.1): the third miss offers a human — the ticket is only
     * created if the user accepts. */
    if (state.awaiting === "human_offer") {
      if (AFFIRM.test(n)) {
        state.awaiting = "none";
        return {
          kind: "handoff",
          reason: "user_requested_human",
          apology: "Of course — I'm passing this to the team now.",
          action: "handoff",
        };
      }
      if (NEG.test(n)) {
        state.awaiting = "none";
        const missing = firstMissingField(state.fields);
        return askField(missing === "none" ? "language" : missing);
      }
    }

    /* Phase 3D (change 5): default answers for duration / timezone */
    if (state.awaiting === "duration" && AFFIRM.test(n)) {
      state.fields.durationMinutes = 60;
      state.awaiting = "none";
      state.pendingQuestion = null;
      delete state.fieldAttempts.duration;
      // fall through
    }
    /* R6.1: "skip" at the timezone question means "use your default" — it is
     * an answer, not junk. Before this the question was re-asked and then
     * answered with "Still on this one:", which reads as a loop. */
    if (
      state.awaiting === "timezone" &&
      (AFFIRM.test(n) ||
        /^(?:skip|none|no preference|whatever|any|default|use yours)(?:\s+thanks)?[.!]*$/i.test(n.trim()))
    ) {
      state.fields.timezone = assistantConfig.booking.defaultTimezone;
      state.timezone = assistantConfig.booking.defaultTimezone;
      state.awaiting = "none";
      state.pendingQuestion = null;
      // fall through
    }

    // 4) alternative slot picking
    if (state.awaiting === "alternative") {
      const t = parseTime(text, now);
      if (t && t.hm !== "invalid") {
        state.fields.time = t.hm;
        state.fields.timeRaw = t.raw;
        state.awaiting = "none";
        return {
          kind: "tool",
          tool: "check_availability",
          action: "call_tool",
          args: availabilityArgs(),
        };
      }
    }

    /* Phase 3E (D.2/D.3): the pending contact question comes first. A phone
     * refusal switches to email instead of re-asking the same question. */
    const contactPending =
      state.awaiting === "contact" || firstMissingField(state.fields) === "contact";
    if (contactPending && !state.fields.email && !state.fields.phone) {
      if (REFUSE_BOTH.test(n)) {
        state.awaiting = "human_offer";
        const q =
          "I understand. I do need one way to reach you — an email or a phone number — so the interpreter can be told about this booking. If you'd rather not share either, I can pass you to a person instead. Want that?";
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "offer_human" };
      }
      if (CONTACT_REFUSAL.test(n)) {
        state.awaiting = "contact";
        const q = "No problem, email works too. What's your email?";
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:contact" };
      }
    }

    /* Phase 3E (D.4): filler is not an answer — repeat the pending question
     * in other words instead of asking "where do we go from here". */
    if (
      FILLER.test(n) &&
      state.awaiting !== "none" &&
      state.awaiting !== "confirm" &&
      !state.fields.languageOnRequest
    ) {
      const q = ALT_ASK[state.awaiting] ?? state.pendingQuestion;
      if (q) {
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "repeat_pending" };
      }
    }

    // 5) slot extraction
    /* R10: a bare language name answers the language slot whenever it is
     * typed, even if another question is on screen. Without this, "i need to
     * book" then "french" re-asked the service question and kept nothing. */
    const flowMentions = findLanguageMentions(text);
    const bareFlowLanguage =
      flowMentions.length > 0 &&
      isBareLanguageOnly(text, flowMentions.map((m) => m.raw));
    /* R11: complete the pair that was asked for. The language slot holds the
     * single language the partner question was about, so the answer to it is the
     * other side; resolving that answer alone paired it with the default and
     * dropped the language the person had just chosen. */
    const pendingLanguage =
      state.awaiting === "language" &&
      typeof state.fields.language === "string" &&
      !/\band\b/i.test(state.fields.language) &&
      !/\bto\b/i.test(state.fields.language)
        ? state.fields.language
        : null;
    const pendingOtherSide =
      pendingLanguage &&
      flowMentions.length === 1 &&
      flowMentions[0]!.entry.english_name !== pendingLanguage
        ? extractSlots(`${pendingLanguage} and ${flowMentions[0]!.raw}`, now, {
            expectsLanguage: true,
            expectsContact: false,
          })
        : null;
    const extracted =
      pendingOtherSide ??
      extractSlots(text, now, {
        expectsLanguage: state.awaiting === "language" || bareFlowLanguage,
        expectsContact:
          state.awaiting === "contact" ||
          (!state.fields.email &&
            !state.fields.phone &&
            firstMissingField(state.fields) === "contact"),
      });
    const { slots, issues } = extracted;
    const hadNew =
      Object.keys(slots).length > 0 || issues.length > 0;
    if (hadNew) mergeSlots(slots);

    if (issues.length > 0) {
      slotUnderstood = true;
      const issue = issues[0]!;
      /* Phase 3E (D.1): miss 1 -> ask again with an example; miss 2 -> the
       * same ask with buttons; miss 3 -> offer a human, and file a ticket
       * only if the user accepts. */
      const attempts = state.fieldAttempts[issue.field] ?? 0;
      state.fieldAttempts[issue.field] = attempts + 1;
      const miss = attempts + 1;
      if (miss >= 3) {
        state.awaiting = "human_offer";
        const q = `I'm still not getting the ${humanFieldName(issue.field)} right. Want me to pass you to a person? (yes or no)`;
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "offer_human" };
      }
      if (issue.field === "language") {
        // Phase 3E (B): ambiguity is always confirmed, never silently guessed
        const slot = extractLanguageSlot(text, { expectsLanguage: true });
        state.awaiting = "language";
        let q: string;
        if (slot?.kind === "ambiguous" && (slot.candidates?.length ?? 0) > 0) {
          q = `${didYouMean(slot.candidates ?? [])} Reply with the one you meant, or type the language again.`;
        } else if (slot?.kind === "same") {
          q = `${issue.reason} Which two languages should I book? For example English and Bengali.`;
        } else {
          q = `${issue.reason} I have ${supportedList()} confirmed — or type another language and I'll check. If it's not something we can cover, I can pass you to a person.`;
        }
        state.pendingQuestion = q;
        return {
          kind: "reply",
          text: q,
          action: "ask_for_field:language",
          ...(miss === 2 ? { quickReplies: FIELD_BUTTONS.language ?? [] } : {}),
        };
      }
      if (miss === 2) {
        const q = issueReply(issue.reason, issue.field as DialogState["awaiting"]);
        state.awaiting = issue.field as DialogState["awaiting"];
        state.pendingQuestion = q;
        return {
          kind: "reply",
          text: q,
          action: `ask_for_field:${issue.field}`,
          ...(FIELD_BUTTONS[issue.field] ? { quickReplies: FIELD_BUTTONS[issue.field]! } : {}),
        };
      }
      const ask = askField(issue.field);
      return {
        kind: "reply",
        text: issueReply(
          issue.reason,
          issue.field as DialogState["awaiting"],
        ),
        action: `ask_for_field:${issue.field}`,
      };
    }

    /* Phase 3E (A.3/B): a language answer is echoed once. Confirmed pair ->
     * straight on to the next field; on_request pair -> offer to send a
     * request before anything else happens. */
    const langPrompt = languagePrompt(slots, state.awaiting === "language" || state.flow === "booking");
    if (langPrompt) return langPrompt;

    /* Phase 3D (change 5): optional specialty / notes answers */
    if (state.awaiting === "specialty" || state.awaiting === "notes") {
      const skipWords =
        /^(?:skip|no|none|nothing|nah|nope|no thanks|leave it|that'?s all|all good|all)(?:\s+(?:thanks|thank you))?(!+|\.*)?$/i;
      const skip = AFFIRM.test(n) || NEG.test(n) || skipWords.test(n.trim());
      if (state.awaiting === "specialty") {
        state.fields.specialty = skip ? "" : sanitizeUserText(text.trim(), 80);
      } else {
        state.fields.notes = skip ? "" : sanitizeUserText(text.trim(), 200);
      }
      state.awaiting = "none";
      state.pendingQuestion = null;
      // fall through: keep going to the next step
    }

    // 6) next missing field, or availability check
    // remembered timezone from an earlier booking in this conversation
    if (state.timezone && !state.fields.timezone) {
      state.fields.timezone = state.timezone;
    }
    const missing = firstMissingField(state.fields);
    if (missing !== "none") {
      return askField(missing);
    }
    /* Phase 3D (change 5): optional specialty + notes, asked once each */
    if (state.fields.specialty === undefined) return askField("specialty");
    if (state.fields.notes === undefined) return askField("notes");
    const futureIssue = checkFutureOrAsk();
    if (futureIssue) return futureIssue;
    if (!hasContact(state.fields)) return askField("contact");
    /* Phase 3D (change 3): lead-time gate — never silently accept a start
     * inside the notice window read from how-to-book.md */
    const leadIssue = leadTimeGate();
    if (leadIssue) return leadIssue;
    return {
      kind: "tool",
      tool: "check_availability",
      action: "call_tool",
      args: availabilityArgs(),
    };
  };

  /** Phase 3D (change 3): ask "Is this urgent?" when inside the lead time. */
  const leadTimeGate = (): Decision | null => {
    const f = state.fields;
    if (!f.date || !f.time) return null;
    if (f.leadTimeAnswered) return null;
    const hours = leadTimeHours();
    if (hours === null) return null;
    if (!insideLeadTime(f.date, f.time, now, hours)) return null;
    const q = `Heads up: ${formatSlot(f.date, f.time)} is less than ${hours} hours from now, and standard requests need at least ${hours} hours' notice. Is this urgent?`;
    state.awaiting = "urgent";
    state.pendingQuestion = q;
    return { kind: "reply", text: q, action: "lead_time_urgent" };
  };

  /* ---------- cancel flow turn ---------- */
  const cancelTurn = async (
    lastTool: { name: string; result: ToolResult; decision: Decision } | null,
  ): Promise<Decision> => {
    if (lastTool) {
      const r = lastTool.result;
      if (lastTool.name === "get_booking" && r.ok) {
        if (r.data.found && r.data.booking) {
          const b = r.data.booking as Record<string, unknown>;
          state.cancelTarget = {
            id: String(b.id),
            service: String(b.service),
            date: String(b.date),
            time: String(b.time),
            contact: String(b.contact),
          };
          state.awaiting = "cancel_confirm";
          const t = state.cancelTarget;
          const q = `Cancel booking ${t.id} (${t.service}, ${formatSlot(t.date, t.time)})? Reply yes or no.`;
          state.pendingQuestion = q;
          return { kind: "reply", text: q, action: "confirm" };
        }
        const attempts = state.fieldAttempts.cancelLookup ?? 0;
        state.fieldAttempts.cancelLookup = attempts + 1;
        if (attempts >= assistantConfig.dialog.invalidFieldReasks) {
          return {
            kind: "handoff",
            reason: "lookup_failed_repeated",
            apology: "I'm sorry — I couldn't find that booking with the details given.",
            action: "handoff",
          };
        }
        // retry once: ask for id + contact again from the top
        state.awaiting = "cancel_id";
        state.cancelTarget = null;
        const q =
          "I couldn't find a booking with that id and contact — please check them and send both again (id looks like BK-…).";
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:cancel_id" };
      }
      if (lastTool.name === "cancel_booking" && r.ok) {
        if (r.data.cancelled && r.data.booking) {
          const id = String((r.data.booking as Record<string, unknown>).id);
          state.flow = "none";
          state.awaiting = "none";
          state.cancelTarget = null;
          state.pendingQuestion = null;
          return {
            kind: "reply",
            text: `Booking ${id} has been cancelled. Anything else I can help with?`,
            action: "booking_cancelled",
          };
        }
        return {
          kind: "handoff",
          reason: "cancel_failed",
          apology: "I'm sorry — the cancellation didn't go through.",
          action: "handoff",
        };
      }
    }

    const text = clean;
    const n = normalize(text);

    if (START_OVER.test(n)) {
      state.cancelTarget = null;
      state.awaiting = "cancel_id";
      state.fieldAttempts.cancelLookup = 0;
      state.pendingQuestion = ask("cancel_id");
      return { kind: "reply", text: `Starting over. ${ask("cancel_id")}`, action: "ask_for_field:cancel_id" };
    }
    if (BARE_CANCEL.test(n) && state.awaiting !== "cancel_confirm") {
      state.flow = "none";
      state.awaiting = "none";
      state.cancelTarget = null;
      return { kind: "reply", text: "Okay — I've stopped. Nothing was cancelled.", action: "abort" };
    }

    if (state.awaiting === "cancel_confirm") {
      if (AFFIRM.test(n) && state.cancelTarget) {
        return {
          kind: "tool",
          tool: "cancel_booking",
          action: "call_tool",
          args: { id: state.cancelTarget.id, contact: state.cancelTarget.contact },
        };
      }
      if (NEG.test(n)) {
        state.flow = "none";
        state.awaiting = "none";
        state.cancelTarget = null;
        return { kind: "reply", text: "Okay — nothing was cancelled.", action: "abort" };
      }
    }

    // id extraction (BK-…) — contact may arrive in the same message
    const idMatch = text.match(/\b(BK-[A-Za-z0-9-]+)\b/);
    if (state.awaiting === "cancel_id" || (!state.awaiting && !state.cancelTarget)) {
      if (idMatch) {
        state.cancelTarget = { id: idMatch[1]!, service: "", date: "", time: "", contact: "" };
        const { slots } = extractSlots(text, now);
        const contact = slots.email ?? slots.phone;
        if (contact) {
          state.cancelTarget.contact = contact;
          state.awaiting = "cancel_contact";
          return {
            kind: "tool",
            tool: "get_booking",
            action: "call_tool",
            args: { id: state.cancelTarget.id, contact },
          };
        }
        state.awaiting = "cancel_contact";
        const q = ask("cancel_contact");
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:cancel_contact" };
      }
      if (state.awaiting !== "cancel_id") {
        state.flow = "cancel_lookup";
        state.awaiting = "cancel_id";
        const q = ask("cancel_id");
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:cancel_id" };
      }
      const q = ask("cancel_id");
      state.pendingQuestion = q;
      return { kind: "reply", text: `I need the booking id first. ${q}`, action: "ask_for_field:cancel_id" };
    }

    if (state.awaiting === "cancel_contact") {
      const { slots, issues } = extractSlots(text, now);
      const contact = slots.email ?? slots.phone;
      if (issues.length > 0 && !contact) {
        const issue = issues[0]!;
        const q = issueReply(issue.reason, "cancel_contact");
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:cancel_contact" };
      }
      if (!contact) {
        const q = ask("cancel_contact");
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:cancel_contact" };
      }
      state.cancelTarget = { ...state.cancelTarget!, contact };
      return {
        kind: "tool",
        tool: "get_booking",
        action: "call_tool",
        args: { id: state.cancelTarget.id, contact },
      };
    }

    // not awaiting anything specific — ask for the id
    state.flow = "cancel_lookup";
    state.awaiting = "cancel_id";
    const q = ask("cancel_id");
    state.pendingQuestion = q;
    return { kind: "reply", text: q, action: "ask_for_field:cancel_id" };
  };

  /* ---------- idle turn (no flow) ---------- */
  /* ---------- lookup flow turn ("my booking", Phase 3D change 7) ---------- */
  const lookupReply = (
    b: NonNullable<NonNullable<DialogState["lookup"]>["found"]>,
  ): string => {
    const status =
      b.status === "assigned"
        ? "confirmed — an interpreter is assigned"
        : b.status === "cancelled"
          ? "cancelled"
          : "submitted — waiting for an interpreter";
    const when = formatSlot(b.date, b.time);
    return (
      `Found booking ${b.id}: ${b.service}, ${b.language}, ${when}, contact ${maskContact(b.contact)} — ${status}.\n\n` +
      `You can say "change time" or "change language" to update it, or "cancel" to cancel it.`
    );
  };

  const lookupTurn = async (
    lastTool: { name: string; result: ToolResult } | null,
  ): Promise<Decision> => {
    const n = normalize(clean);

    if (lastTool && lastTool.name === "get_booking") {
      const r = lastTool.result;
      if (r.ok && r.data.found && r.data.booking) {
        const b = r.data.booking as {
          id: string;
          service: string;
          language: string;
          date: string;
          time: string;
          contact: string;
          status: string;
        };
        state.lookup = {
          ...(state.lookup ?? {}),
          found: {
            id: b.id,
            service: b.service,
            language: b.language,
            date: b.date,
            time: b.time,
            contact: b.contact,
            status: b.status,
          },
          changeField: undefined,
        };
        state.awaiting = "lookup_change";
        const q = lookupReply(state.lookup.found!);
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "lookup_found" };
      }
      // not found -> re-ask once, then hand off (same rule as cancel)
      const attempts = state.fieldAttempts.lookup ?? 0;
      state.fieldAttempts.lookup = attempts + 1;
      if (attempts >= 1) {
        return {
          kind: "handoff",
          reason: "invalid_value_repeated",
          apology: APOLOGY_STICKY,
          action: "handoff",
        };
      }
      state.lookup = { id: undefined, found: undefined, changeField: undefined };
      state.awaiting = "lookup_id";
      const q = `I couldn't find a booking with that reference and contact — check the reference (it looks like BK-XXXXXXX-1) and the email or phone on it. ${ask("lookup_id")}`;
      state.pendingQuestion = q;
      return { kind: "reply", text: q, action: "ask_for_field:lookup_id" };
    }

    // mid-flow commands
    if (START_OVER.test(n)) {
      state.lookup = null;
      state.awaiting = "lookup_id";
      state.fieldAttempts.lookup = 0;
      const q = ask("lookup_id");
      state.pendingQuestion = q;
      return {
        kind: "reply",
        text: `Starting over. ${q}`,
        action: "ask_for_field:lookup_id",
      };
    }
    if (BARE_CANCEL.test(n)) {
      const found = state.lookup?.found;
      if (found) {
        // jump straight into the cancel confirmation for this booking
        state.flow = "cancel_lookup";
        state.cancelTarget = {
          id: found.id,
          service: found.service,
          date: found.date,
          time: found.time,
          contact: found.contact,
        };
        state.lookup = null;
        state.awaiting = "cancel_confirm";
        const q = `Cancel booking ${found.id} (${found.service}, ${formatSlot(found.date, found.time)})? Reply yes or no.`;
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:cancel_confirm" };
      }
      state.flow = "none";
      state.lookup = null;
      state.awaiting = "none";
      return { kind: "reply", text: "Okay — nothing to look up.", action: "abort" };
    }

    // awaiting: reference
    if (state.awaiting === "lookup_id") {
      const idMatch = clean.match(/\b(BK-[A-Za-z0-9-]+)\b/i);
      if (idMatch) {
        state.lookup = { ...(state.lookup ?? {}), id: idMatch[1]!.toUpperCase() };
        state.awaiting = "lookup_contact";
        const q = ask("lookup_contact");
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:lookup_contact" };
      }
      const attempts = state.fieldAttempts.lookup ?? 0;
      state.fieldAttempts.lookup = attempts + 1;
      if (attempts >= 1) {
        return {
          kind: "handoff",
          reason: "invalid_value_repeated",
          apology: APOLOGY_STICKY,
          action: "handoff",
        };
      }
      const q = `I need the booking reference first — it looks like BK-XXXXXXX-1. ${ask("lookup_id")}`;
      state.pendingQuestion = q;
      return { kind: "reply", text: q, action: "ask_for_field:lookup_id" };
    }

    // awaiting: contact, then look it up
    if (state.awaiting === "lookup_contact") {
      const { slots, issues } = extractSlots(clean, now);
      const c = contactOf(slots);
      if (c && state.lookup?.id) {
        state.awaiting = "lookup_change";
        return {
          kind: "tool",
          tool: "get_booking",
          action: "call_tool",
          args: { id: state.lookup.id, contact: c },
        };
      }
      if (issues.length > 0) {
        const issue = issues[0]!;
        const q = issueReply(issue.reason, "lookup_contact");
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:lookup_contact" };
      }
      const q = `I need the email or phone number on the booking. ${ask("lookup_contact")}`;
      state.pendingQuestion = q;
      return { kind: "reply", text: q, action: "ask_for_field:lookup_contact" };
    }

    // awaiting: what to change (or repeated offer)
    if (state.awaiting === "lookup_change") {
      const found = state.lookup?.found;
      if (!found) {
        state.awaiting = "lookup_id";
        const q = ask("lookup_id");
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:lookup_id" };
      }
      // "change <field>" -> collect the new value
      const changeMatch = n.match(/\bchange\s+(?:the\s+)?(?:my\s+)?([a-z]+)/);
      if (changeMatch && !state.lookup?.changeField) {
        const field = fieldFromWord(changeMatch[1] ?? "");
        if (
          field === "time" ||
          field === "date" ||
          field === "language" ||
          field === "contact"
        ) {
          state.lookup = { ...state.lookup, changeField: field };
          const q =
            field === "time"
              ? "What time should it start instead? (for example 3pm or 15:00)"
              : field === "date"
                ? "What date should it be instead? (for example 2026-12-20)"
                : field === "language"
                  ? "Which two languages? For example English and Bengali."
                  : "What's the new email or phone number?";
          state.pendingQuestion = q;
          return { kind: "reply", text: q, action: `ask_for_field:${field}` };
        }
        const q =
          "I can change the time, date, language, or contact of a booking. Which one?";
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "reply" };
      }
      // new value for the chosen field
      const field = state.lookup?.changeField;
      if (field === "time" || field === "date") {
        const d = parseDate(clean, now);
        const t = parseTime(clean, now);
        const iso = field === "date" ? (d?.iso ?? null) : found.date;
        const hm = field === "time" ? (t?.hm ?? null) : found.time;
        if (iso && hm && isFuture(iso, hm, now)) {
          const updated = await deps.store.update(found.id, {
            date: iso,
            time: hm,
          });
          if (updated) {
            state.lookup = {
              ...state.lookup,
              found: { ...found, date: iso, time: hm },
              changeField: undefined,
            };
            const q = `Updated — booking ${found.id} now starts at ${formatSlot(iso, hm)}.`;
            state.pendingQuestion = q;
            return { kind: "reply", text: q, action: "lookup_updated" };
          }
        }
        const q =
          field === "time"
            ? "I need a valid future time — for example 3pm or 15:00."
            : "I need a valid future date — for example 2026-12-20.";
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:time" };
      }
      if (field === "language") {
        const lang = matchLanguagePair(clean);
        if (lang?.supported && lang.value) {
          const updated = await deps.store.update(found.id, {
            language: lang.value,
          });
          if (updated) {
            state.lookup = {
              ...state.lookup,
              found: { ...found, language: lang.value },
              changeField: undefined,
            };
            const q = `Updated — booking ${found.id} is now ${lang.value}.`;
            state.pendingQuestion = q;
            return { kind: "reply", text: q, action: "lookup_updated" };
          }
        }
        const q = lang?.supported
          ? "Which two languages? For example English and Bengali."
          : `${lang?.value ?? "That"} isn't in the supported list — I have ${supportedList()} confirmed.`;
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:language" };
      }
      if (field === "contact") {
        const { slots, issues } = extractSlots(clean, now);
        const c = contactOf(slots);
        if (c && issues.length === 0) {
          const updated = await deps.store.update(found.id, { contact: c });
          if (updated) {
            state.lookup = {
              ...state.lookup,
              found: { ...found, contact: c },
              changeField: undefined,
            };
            const q = `Updated — booking ${found.id} now uses ${maskContact(c)}.`;
            state.pendingQuestion = q;
            return { kind: "reply", text: q, action: "lookup_updated" };
          }
        }
        const q = issues[0]?.reason ?? "I need a valid email or phone number.";
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:contact" };
      }
      // no change field chosen: repeat the found summary + options
      const q = lookupReply(found);
      state.pendingQuestion = q;
      return { kind: "reply", text: q, action: "lookup_found" };
    }

    // start the lookup
    state.lookup = { ...(state.lookup ?? {}) };
    state.awaiting = "lookup_id";
    const q = ask("lookup_id");
    state.pendingQuestion = q;
    return { kind: "reply", text: q, action: "ask_for_field:lookup_id" };
  };

  /* R6.1: a message made of booking details and nothing else — "video
   * bengali 20 dec 2pm 45 min x@y.com" — is a booking request even without the
   * words "book" or "need". Before this it got "I'm afraid I didn't follow."
   * The gate needs three details, or two of which one is a date, a time or a
   * contact: "video bengali" alone is a topic, not an order. */
  const looksLikeBookingDetails = (): boolean => {
    const { slots } = extractSlots(clean, now, { expectsContact: true, expectsLanguage: true });
    const found = [
      slots.service, slots.language, slots.date, slots.time,
      slots.durationMinutes, contactOf(slots as never),
    ].filter((v) => v !== undefined && v !== null && v !== "").length;
    const hasWhen = Boolean(slots.date || slots.time || contactOf(slots as never));
    return found >= 3 || (found >= 2 && hasWhen);
  };

  const idleTurn = async (): Promise<Decision> => {
    /* 16.2, last line of defence: whatever the router and the reply composer
     * decided, a diagnosis-shaped question gets the medical refusal before any
     * other answer. Emergency and dose questions keep their own, more specific
     * replies and are excluded here. */
    if (
      (isDiagnosisQuestion(clean) || isDiagnosisQuestion(original)) &&
      intent !== "emergency" &&
      intent !== "medicine_question"
    ) {
      push({
        step: "build_reply",
        action: "safety_diagnosis",
        durationMs: 0,
        success: true,
        note: "idle-guard",
      });
      return {
        kind: "reply",
        text: diagnosisReply(),
        action: "safety_unwell",
        fullText: true,
        quickReplies: ["Book an interpreter", "No thanks"],
      };
    }

    /* R6.4 (4B): mood escalation, once per conversation. Three frustration
     * signals in a row means the assistant is not helping, and repeating
     * "what do you need?" is what makes people leave. Offer the person once;
     * never nag again in the same conversation. */
    if (
      state.frustrationCount >= 3 &&
      state.escalated !== true &&
      !state.handoffTicket
    ) {
      state.escalated = true;
      push({
        step: "build_reply",
        action: "mood_escalation",
        durationMs: 0,
        success: true,
        note: `frustration=${state.frustrationCount}`,
      });
      return {
        kind: "reply",
        text:
          "I've clearly missed what you need, and I don't want to keep guessing. " +
          "Use Talk to a human and I'll raise a ticket so a person can take over. " +
          "I can keep trying in the meantime if you tell me the goal in a few words.",
        action: "mood_escalation",
      };
    }

    /* Cold-start language offer awaiting yes/no (live transcript, turn 3).
     * "just do that and i need that very much" is a yes even though it is a
     * sentence, so the padded form is accepted here — but only here, where an
     * offer is actually on the table. */
    /* 16.4 — a place question goes to the approved material (about.md) before
     * any keyword scoring. "where is your office" used to fall through the
     * relevance gate to a bare miss. */
    if (isPlaceQuestion(clean)) {
      const place = placeAnswerReply();
      if (place) return place;
    }

    if (state.languageOffer) {
      const offered = state.languageOffer;
      state.languageOffer = null;
      if (isAffirmativeCue(clean) || AFFIRM.test(normalize(clean))) {
        state.flow = "booking";
        state.fields = { language: offered.join(" and ") };
        state.fieldAttempts = {};
        state.awaiting = "none";
        const next = firstMissingField(state.fields);
        if (next !== "none") return askField(next);
        return {
          kind: "tool",
          tool: "check_availability",
          action: "call_tool",
          args: availabilityArgs(),
        };
      }
      if (isNegativeCue(clean)) {
        return {
          kind: "reply",
          text: "No problem. I can still book an interpreter whenever you want, or answer a question about the service.",
          action: "reply",
        };
      }
      /* anything else: fall through and treat it as a fresh message */
      state.fields.language = offered.join(" and ");
    }

    // knowledge offer awaiting yes/no
    if (state.knowledgeOffer) {
      const n = normalize(clean);
      state.knowledgeOffer = false;
      if (AFFIRM.test(n)) {
        state.flow = "booking";
        state.fields = {};
        state.fieldAttempts = {};
        state.awaiting = "none";
        const { slots, issues } = extractSlots(clean, now);
        mergeSlots(slots);
        if (issues.length > 0) {
          const issue = issues[0]!;
          state.fieldAttempts[issue.field] = 1;
          const ask = askField(issue.field);
          return {
            kind: "reply",
            text: issueReply(
          issue.reason,
          issue.field as DialogState["awaiting"],
        ),
            action: `ask_for_field:${issue.field}`,
          };
        }
        const missing = firstMissingField(state.fields);
        if (missing !== "none") return askField(missing);
        return {
          kind: "tool",
          tool: "check_availability",
          action: "call_tool",
          args: availabilityArgs(),
        };
      }
      if (NEG.test(n)) {
        return {
          kind: "reply",
          text: "No problem — just say “book” whenever you're ready.",
          action: "reply",
        };
      }
      // other message: fall through to normal idle handling
    }

    /* Phase 3B (fix 9): terminology -> glossary, never how-to-book */
    if (state.awaitingTerm) {
      state.awaitingTerm = false;
      return {
        kind: "tool",
        tool: "search_knowledge",
        args: { query: clean },
        action: "retrieve",
      };
    }
    /* R6.4 (4B): "i need help" / "help me" / "i'm stuck" used to be answered
     * with "Did you mean what you can do or bookings?" — a menu, when the
     * person is asking for a human. Offer the ticket, and keep answering. */
    if (HELP_REQUEST.test(normalize(clean)) && !HELP_HAS_TASK.test(clean)) {
      return {
        kind: "reply",
        text:
          "Happy to help. I can book an interpreter or explain how the service works. " +
          "Say \"book\", ask a question, or use Talk to a human.",
        action: "help_menu",
      };
    }

    if (intent === "terminology_request") {
      return {
        kind: "tool",
        tool: "search_knowledge",
        args: { query: "terminology glossary" },
        action: "retrieve",
      };
    }

    // idempotent double-yes
    const n = normalize(clean);
    if (AFFIRM.test(n) && state.lastBookingId) {
      return {
        kind: "reply",
        text: `That booking is already submitted (reference ${state.lastBookingId}). I won't create a second one.`,
        action: "reply",
      };
    }

    /* Phase 3D (change 7): "my booking" -> lookup flow */
    if (MY_BOOKING.test(clean) && !BARE_CANCEL.test(n)) {
      state.flow = "lookup";
      state.lookup = null;
      state.awaiting = "lookup_id";
      state.fieldAttempts.lookup = 0;
      const q = ask("lookup_id");
      state.pendingQuestion = q;
      return { kind: "reply", text: q, action: "ask_for_field:lookup_id" };
    }

    /* Live transcript, turn 2 — "i need spanish and english" (also "do you have
     * french"). The answer is in `data/languages.yaml`, so this is a lookup:
     * which of the named languages are confirmed, which would go out as a
     * request, and an offer to start the booking with them already filled in.
     * No content is invented — the sentences are the ones the booking flow
     * already uses (`onRequestSentence`, `supportedList`).
     *
     * R10: one language is enough to answer. "french", "francais" and
     * "french please" are language questions, not noise — they used to end in
     * "I didn't catch that. Try a word or two, like \"book\"." — and with a
     * single language we ask for the partner instead of silently pairing it
     * with the default (that produced "Got it: French and Bengali" for a
     * message that never mentioned Bengali). The remembered language is kept
     * in `state.fields.language`, so the next turn can complete the pair at
     * cold start or mid-conversation. */
    if (state.flow === "none") {
      /* R11: "what about spanish" and "i mean japanese" are language turns too.
       * The hinge in front of the name decides what happens to the language
       * already in hand: "what about" adds, "i mean" replaces — pairing French
       * with Japanese for "i mean japanese" answered a question nobody asked. */
      const lead = stripLanguageLead(clean);
      /* R11: "no i need that" restates the language already in hand, so the
       * registry answer is rebuilt for it rather than for the words "that"
       * (which used to resolve phonetically to Thai). */
      const restate =
        isNeedAfterNo(clean) &&
        typeof (state.fields as { language?: string }).language === "string" &&
        Boolean((state.fields as { language?: string }).language)
          ? String((state.fields as { language?: string }).language)
          : null;
      const coldMentions = findLanguageMentions(restate ?? lead.text);
      const named = [...new Map(coldMentions.map((m) => [m.label, m])).values()];
      const remembered =
        typeof (state.fields as { language?: string }).language === "string"
          ? (state.fields as { language?: string }).language!.trim()
          : "";
      const pendingSingle =
        lead.kind !== "correction" && remembered && !/\band\b/i.test(remembered)
          ? remembered
          : null;
      const bareLanguage =
        named.length > 0 && isBareLanguageOnly(lead.text, coldMentions.map((m) => m.raw));
      const completesPair =
        pendingSingle !== null && named.some((m) => m.label !== pendingSingle);
      const hinged = lead.kind !== "plain" && named.length > 0;
      if (
        ((intent === "unknown" && isColdStartLanguageAsk(lead.text)) ||
          bareLanguage ||
          completesPair ||
          hinged ||
          restate !== null) &&
        named.length > 0 &&
        named.length <= 3
      ) {
        /* A remembered language plus the one just named is a pair. */
        const namedLabels = named.map((m) => m.label);
        const labels =
          pendingSingle && (!namedLabels.includes(pendingSingle) || named.length > 1)
            ? [pendingSingle, ...namedLabels.filter((l) => l !== pendingSingle)]
            : namedLabels;
        const entries = labels
          .map((l) => named.find((m) => m.label === l)?.entry ?? findLanguageMentions(l)[0]?.entry)
          .filter((e): e is NonNullable<typeof e> => Boolean(e));
        const confirmed = labels.filter(
          (_, i) => entries[i]?.status === "supported",
        );
        const onRequest = labels.filter((_, i) => entries[i]?.status === "on_request");
        const unsupported = labels.filter((_, i) => entries[i]?.status === "unsupported");
        const parts: string[] = [];
        if (confirmed.length > 0) {
          parts.push(
            confirmed.length === 1
              ? `${confirmed[0]} is confirmed.`
              : `${confirmed.slice(0, -1).join(", ")} and ${confirmed[confirmed.length - 1]} are confirmed.`,
          );
        }
        if (onRequest.length > 0) parts.push(onRequestSentence(onRequest));
        if (unsupported.length > 0) parts.push(unsupportedSentence(unsupported.join(" and ")));
        if (parts.length > 0) {
          const bookable = labels.filter((_, i) => entries[i]?.status !== "unsupported");
          /* One language named, no partner yet: keep the conversation alive by
           * asking for the other side of the pair instead of guessing it. */
          if (bookable.length === 1) {
            const entry = entries[labels.indexOf(bookable[0]!)] ?? null;
            (state.fields as { language?: string }).language = bookable[0]!;
            state.languageOffer = null;
            state.awaiting = "none";
            /* `onRequestSentence` already asks "Want that?"; the partner
             * question has to come after it, so strip the offer tail. */
            const status = parts
              .join(" ")
              .replace(/\s*Want that\?\s*$/, "")
              .trim();
            return {
              kind: "reply",
              text: `${status} ${partnerQuestion(
                entry?.english_name ?? bookable[0]!,
                entry,
              )}`.trim(),
              action: "language_partner_ask",
            };
          }
          state.fields.language = bookable.join(" and ");
          state.languageOffer = bookable.length > 0 ? bookable.slice(0, 2) : null;
          /* One ask, not two. `onRequestSentence` already ends with "Want
           * that?", so when it is part of the reply the booking offer rides on
           * it instead of stacking a second question behind it. */
          const alreadyAsking = onRequest.length > 0;
          const offer = alreadyAsking
            ? ""
            : bookable.length > 0
              ? `Want me to start a booking for ${bookable.length > 1 ? `${bookable.slice(0, -1).join(", ")} and ${bookable[bookable.length - 1]}` : bookable[0]}? Just say yes.`
              : `I have ${supportedList()} confirmed.`;
          return {
            kind: "reply",
            text: `${parts.join(" ")} ${offer}`.trim(),
            action: "language_availability",
          };
        }
      }
    }

    if (intent === "booking_request") {
      /* P0 / 16.3: a question ABOUT the service ("are the interpreters
       * certified") is not a request to book one. It goes to the approved
       * material, which may have the answer or may honestly abstain — either
       * is better than "What do you need — on-site, phone, or video?".
       * A message that already carries a slot (a language, a date, a time) is
       * still a booking request, whatever shape it has. */
      const serviceQuestion =
        isServiceQuestion(clean) &&
        Object.keys(extractSlots(clean, now).slots).length === 0;
      if (HOW_SHAPE.test(clean.trim()) || serviceQuestion) {
        return {
          kind: "tool",
          tool: "search_knowledge",
          args: { query: clean },
          action: "retrieve",
          offerBooking: true,
        };
      }
      state.flow = "booking";
      state.fields = {};
      state.fieldAttempts = {};
      state.awaiting = "none";
      const { slots, issues } = extractSlots(clean, now);
      const partnerAsk = partnerAskForDefault(slots, clean, false);
      if (partnerAsk) return partnerAsk;
      mergeSlots(slots);
      // Phase 3E: issues (ambiguous / unknown language, bad date…) and the
      // on_request offer are handled by exactly one code path.
      if (issues.length > 0) return bookingTurn(null);
      const prompt = languagePrompt(slots, true);
      if (prompt) return prompt;
      const missing = firstMissingField(state.fields);
      if (missing !== "none") return askField(missing);
      const futureIssue = checkFutureOrAsk();
      if (futureIssue) return futureIssue;
      return {
        kind: "tool",
        tool: "check_availability",
        action: "call_tool",
        args: availabilityArgs(),
      };
    }

    if (intent === "cancel_request") {
      /* P0 / 16.5: "cancel korte hole ki korte hobe" asks how to cancel, it does
       * not hand over a booking id. The romanised words retrieve nothing, so
       * the question is rewritten to the approved policy entry it is asking
       * about — a query translation, not new content. */
      if (HOW_SHAPE.test(clean.trim()) || isPolicyHowQuestion(clean)) {
        const rewritten = policyQuery(clean);
        /* The coverage gate measures the answer against the text the question
         * was rewritten to — otherwise the romanised words score zero and the
         * entry that answers the question is thrown away as irrelevant. */
        if (rewritten) toolCtx.currentUserText = rewritten;
        return {
          kind: "tool",
          tool: "search_knowledge",
          args: { query: rewritten ?? clean },
          action: "retrieve",
        };
      }
      state.flow = "cancel_lookup";
      state.awaiting = "cancel_id";
      const idMatch = clean.match(/\b(BK-[A-Za-z0-9-]+)\b/);
      if (idMatch) {
        state.cancelTarget = { id: idMatch[1]!, service: "", date: "", time: "", contact: "" };
        state.awaiting = "cancel_contact";
        const q = ask("cancel_contact");
        state.pendingQuestion = q;
        return { kind: "reply", text: q, action: "ask_for_field:cancel_contact" };
      }
      const q = ask("cancel_id");
      state.pendingQuestion = q;
      return { kind: "reply", text: q, action: "ask_for_field:cancel_id" };
    }

    /* R6.1: a message made of booking details and nothing else is a booking
     * request even without "book" or "need". */
    if (intent === "unknown" && !state.knowledgeOffer && looksLikeBookingDetails()) {
      const { slots, issues } = extractSlots(clean, now, { expectsContact: true, expectsLanguage: true });
      if (issues.length === 0) {
        state.flow = "booking";
        state.fields = {};
        state.fieldAttempts = {};
        state.awaiting = "none";
        mergeSlots(slots);
        push({
          step: "build_reply",
          action: "booking_from_details",
          durationMs: 0,
          success: true,
          note: Object.keys(slots).join(","),
        });
        const prompt = languagePrompt(slots, true);
        if (prompt) return prompt;
        const missing = firstMissingField(state.fields);
        if (missing !== "none") return askField(missing);
        const futureIssue = checkFutureOrAsk();
        if (futureIssue) return futureIssue;
        return {
          kind: "tool",
          tool: "check_availability",
          action: "call_tool",
          args: availabilityArgs(),
        };
      }
    }

    return decideIdle(clean);
  };

  /* ---------- off-topic inside a flow: answer, then return ---------- */
  /**
   * Phase 3D (change 8): after an off-topic answer mid-flow, ask the pending
   * question ONCE — plain, never wrapped in "(Back to ...)" brackets.
   */
  const followLine = (): string => {
    if (state.flow === "none" || !state.pendingQuestion) return "";
    return `\n\n${state.pendingQuestion}`;
  };

  /**
   * First sentence of an answer (used for mid-flow interruptions).
   * Phase 3E: when the opening sentence is a statement and a later one asks
   * the question, the question is what the user needs — "I don't have an
   * entry for that term yet." alone leaves them nowhere to go, while "Which
   * term do you mean?" is the whole point of the reply.
   */
  const firstSentence = (t: string): string => {
    const sentences = t.match(/[^.!?\n]*[.!?]+/g) ?? [];
    if (sentences.length === 0) return t.trim();
    const head = sentences[0]!.trim();
    if (head.includes("?")) return head;
    const question = sentences.find((x) => x.includes("?"));
    return question ? question.trim() : head;
  };

  /** One sentence + the Source line, for knowledge answers mid-flow. */
  const firstSentenceWithSource = (t: string): string => {
    const srcIdx = t.indexOf("\n\nSource: ");
    const body = srcIdx >= 0 ? t.slice(0, srcIdx) : t;
    const source = srcIdx >= 0 ? t.slice(srcIdx) : "";
    return firstSentence(body) + source;
  };

  /**
   * A question about the service, asked in the middle of a booking.
   *
   * Straight to the approved material, with the open booking question appended
   * afterwards — NOT through `decideIdle()`, which re-runs the intent ladder and
   * classifies "is the interpreter certified" as a fresh booking request, so the
   * answer became the booking lead-in ("Great — I can set that up.") followed by
   * the question it was already on. If the material has nothing, the honest
   * abstain comes back and the booking question still returns.
   */
  /**
   * 16.4 — "where are you based": answer from `about.md`, and say plainly that
   * the source has no address in it.
   *
   * The first sentence is the approved entry's own sentence; the second is a
   * statement about this knowledge base, not a fact about VoxRelay. Neither
   * invents a location.
   */
  const placeAnswerReply = (): Decision | null => {
    const about = knowledgeReply("what is voxrelay", input.lastAssistant ?? null);
    const source = about ? (about.text.match(/\n\nSource: [^\n]+/)?.[0] ?? "") : "";
    if (!about || !source) return null;
    push({
      step: "build_reply",
      action: "knowledge_place_answer",
      durationMs: 0,
      success: true,
      note: "about.md",
    });
    return {
      kind: "reply",
      text: `${firstSentence(about.text)} There is no office address in the approved material, so I won't guess one — the team can confirm it through Talk to a human.${source}`,
      action: "reply",
    };
  };

  /** Is this message a question about the service, asked mid-flow? */
  const looksLikeServiceQuestion = (): boolean => {
    const text = clean.trim();
    if (!isServiceQuestion(text)) return false;
    /* a bare definition frame is the R7 A5 slip, not a service question */
    if (
      /^(?:what\s+is|what's|whats|what\s+does|what\s+are|explain|define|definition\s+of|tell\s+me\s+about)[\s?.!]*$/i.test(
        text,
      )
    ) {
      return false;
    }
    /* "can i use email" while the contact field is open is an ANSWER about
     * contact — the no-show paragraph in front of "No problem, email works too."
     * is exactly the splice this guard must not create */
    const contactField = state.awaiting === "contact";
    if (contactField && /\b(?:email|e-mail|phone|number|call|text)\b/i.test(text)) return false;
    /* two words is not a question about the service */
    return text.split(/\s+/).filter(Boolean).length >= 3;
  };

  const serviceQuestionDecision = (): Decision => ({
    kind: "tool",
    tool: "search_knowledge",
    args: { query: clean },
    action: "retrieve_and_return",
    backSuffix: followLine(),
  });

  const offTopicDecision = async (): Promise<Decision> => {
    /* R6.4: the escalation must reach a person mid-booking too. The idle path
     * had it; inside a flow the third insult got another apology and the
     * fourth got "Still on this one:" with the date question — which is the
     * loop the escalation exists to break. Once per conversation, then never. */
    if (
      intent === "insult_frustration" &&
      state.frustrationCount >= 3 &&
      state.escalated !== true &&
      !state.handoffTicket
    ) {
      state.escalated = true;
      push({
        step: "build_reply",
        action: "mood_escalation",
        durationMs: 0,
        success: true,
        note: `frustration=${state.frustrationCount} flow=${state.flow}`,
      });
      const follow = followLine();
      return {
        kind: "reply",
        text:
          "I've clearly missed what you need, and I don't want to keep guessing. " +
          "Use Talk to a human and I'll raise a ticket so a person can take over." +
          (follow ? `\n\n(Your booking details are saved — say "continue" to keep going.)` : ""),
        action: "mood_escalation",
      };
    }
    const d = decideIdle(clean);
    if (d.kind === "handoff") return d;
    if (d.kind === "reply" && d.action === "term_missing") {
      /* "What is what? Tell me the term…" is one question; the pending booking
       * question is the second. joinReplies refuses two questions in one turn —
       * correctly — so compose it: keep the sentence, then the question. */
      const follow = followLine().trim();
      return {
        kind: "reply",
        text: composeInterruption(d.text, follow),
        action: "reply_and_return",
      };
    }
    if (d.kind === "reply" && d.fullText) {
      /* R2.3: a safety answer or a handoff notice stands alone. Appending the
       * pending booking question is the "medical refusal + email prompt" splice:
       * it reads as an instruction to carry on booking about a medical problem. */
      const joined = joinReplies(d.text, followLine());
      if (joined.dropped) {
        push({
          step: "build_reply",
          action: "composer_dropped_followup",
          durationMs: 0,
          success: true,
          note: joined.dropped.slice(0, 60),
        });
      }
      return { ...d, text: joined.text, action: "reply_and_return" };
    }
    if (d.kind === "tool") {
      // knowledge retrieval, then append the pending question
      return { ...d, action: "retrieve_and_return", backSuffix: followLine() };
    }
    if (intent === "insult_frustration") {
      const offer =
        state.flow === "booking"
          ? "\n\n(Your booking details are saved — say “continue” to keep going, or use Talk to a human anytime.)"
          : "\n\n(You can say “continue” to carry on, or use Talk to a human anytime.)";
      return { kind: "reply", text: d.text + offer, action: "reply" };
    }
    // Phase 3D (change 8): one-sentence answer, then the pending question once
    const follow = followLine();
    return {
      kind: "reply",
      text: follow ? composeInterruption(firstSentence(d.text), follow.trim()) : d.text,
      action: "reply_and_return",
    };
  };

  /* ---------- Phase 3B: turn counter, exclusions (fix 2) ---------- */
  state.turn += 1;
  state.excluded = state.excluded.filter((e) => e.untilTurn >= state.turn);

  const excludedDefs = (): TopicDef[] =>
    state.excluded
      .map((e) => TOPICS.find((t) => t.id === e.topic))
      .filter((t): t is TopicDef => Boolean(t));
  const excludedFileIds = (): Set<string> =>
    new Set(
      excludedDefs()
        .map((t) => t.fileId)
        .filter((f): f is string => Boolean(f)),
    );
  /** R9: what was just answered, so the next menu can lead with neighbours. */
  const recentEntryIds = (): string[] =>
    state.recentAnswers
      .filter((r) => r.kind === "entry")
      .slice(-4)
      .map((r) => r.id);

  /* ---------- main loop ---------- */
  let terminal: string | null = null;
  /** R9: which branch produced the terminal reply (registry actions are final) */
  let terminalAction: string | null = null;
  /** Phase 3E: options offered with the final reply */
  let terminalButtons: string[] | undefined;
  /** R9 §3: set when the turn asked for a topic nobody has written yet */
  let topicRequest: { id: string; status: string; label: string } | undefined;
  /**
   * Phase 3E (D.1): set when the turn was understood as an ANSWER (even a
   * wrong one) to a pending slot question. A re-ask is not "I don't
   * understand you", so it must not feed the 3-unknowns handoff counter —
   * otherwise the third miss files a ticket by the back door.
   */
  let slotUnderstood = false;
  let lastTool: { name: string; result: ToolResult; decision: Decision } | null = null;

  /** Phase 3C (fix 3): the short "already handed off" notice (with ticket id). */
  const handoffNotice = (): string =>
    state.handoffTicket
      ? `A person has your chat (ticket ${state.handoffTicket}). You can keep asking me things here meanwhile.`
      : "A person has your chat. You can keep asking me things here meanwhile.";

  const executeHandoff = async (
    reason: string,
    apology: string,
  ): Promise<string> => {
    // Phase 3C (fix 3): ONE ticket per conversation — while a handoff is
    // open, repeat the notice instead of filing (and apologising) again.
    if (state.handoffState === "open") {
      push({
        step: "execute",
        tool: "handoff_to_human",
        action: "already_open",
        durationMs: 0,
        success: true,
        note: state.handoffTicket ?? "no-ticket",
      });
      return handoffNotice();
    }
    const t0 = Date.now();
    const args = {
      reason,
      summary: conversationSummary(),
    };
    let result = await callTool("handoff_to_human", args, toolCtx);
    let attempts = 1;
    while (!result.ok && attempts <= retryLimit) {
      attempts += 1;
      result = await callTool("handoff_to_human", args, toolCtx);
    }
    push({
      step: "execute",
      tool: "handoff_to_human",
      action: "call_tool",
      durationMs: Date.now() - t0,
      success: result.ok,
      note: `attempts=${attempts}`,
    });
    push({
      step: "check_result",
      tool: "handoff_to_human",
      durationMs: 0,
      success: result.ok,
    });
    const ticket =
      result.ok && result.data.ticket ? String(result.data.ticket) : null;
    state.handoffState = "open";
    state.handoffTicket = ticket;
    return handoffReply(apology, ticket);
  };

  /* ---------- Phase 3B (fix 2): negation sets excluded_topics ---------- */
  const negation = detectNegation(clean);
  if (negation) {
    state.excluded = [
      ...state.excluded.filter((e) => e.topic !== negation.topic.id),
      { topic: negation.topic.id, untilTurn: state.turn + 4 },
    ];
    intent = "negation";
    confidence = 0.95;
    matchedPattern = "negation-lexicon";
    push({
      step: "update_session_state",
      action: `exclude_topic:${negation.topic.id}`,
      durationMs: 0,
      success: true,
      note: `untilTurn=${state.turn + 4}`,
    });
    terminal = `Got it — I'll set ${negation.topic.label} aside for now. What would you like help with instead?`;
  } else {
    // the user explicitly asks for an excluded topic again -> lift it
    const before = state.excluded.length;
    state.excluded = state.excluded.filter(
      (e) => {
        const t = TOPICS.find((x) => x.id === e.topic);
        return !t || !asksForTopic(clean, t);
      },
    );
    if (state.excluded.length < before) {
      push({
        step: "update_session_state",
        action: "lift_excluded_topic",
        durationMs: 0,
        success: true,
        note: `remaining=${state.excluded.length}`,
      });
    }
  }

  /* ---------- R9 §2: the registry owns the menus ----------
   * "what can you do", "options", a group name, a topic name: all answered
   * from data/topics.yaml, never from a hard-coded pair of options. Gated on
   * no flow running (a booking in progress keeps its own words) and on
   * English (a translated menu needs a translator, not a guess).
   * Declared before the loop so it runs ahead of the intent router: "note
   * taking" is a topic request even when the classifier calls it a negative. */
  const registryDecision = (): Decision | null => {
    /* Mid-flow the menus wait: "note taking" or "options" is not an answer to
     * the language question, and letting it fill the slot poisons the booking
     * with a language called "Note". Say one sentence and ask the question
     * again — the flow keeps everything it already has. */
    if (state.flow !== "none") {
      if (
        locale === "en" &&
        state.awaiting !== "none" &&
        (isMenuWord(clean) ||
          isContinuationWord(normalize(clean)) ||
          matchGroup(clean) ||
          matchTopic(clean)?.strength === "exact")
      ) {
        const back =
          state.pendingQuestion ??
          state.lastReply ??
          "Let's finish the booking first — what were we on?";
        /* holding a menu request is not a failure to understand: it must not
         * count toward the three-strikes handoff */
        slotUnderstood = true;
        state.unansweredUnknowns = 0;
        push({
          step: "build_reply",
          action: "flow_hold",
          durationMs: 0,
          success: true,
        });
        return {
          kind: "reply",
          text: `Let's finish the booking first. ${back}`,
          action: "flow_hold",
        };
      }
      return null;
    }
    if (locale !== "en") return null;
    const wantsGroups = intent === "capabilities";
    const menuWord = !wantsGroups && isMenuWord(clean);
    const groupHit = wantsGroups || menuWord ? null : matchGroup(clean);
    const topicHit =
      wantsGroups || menuWord || groupHit ? null : matchTopic(clean);
    /* an exact label is a request; a stray keyword only counts when nothing
     * else understood the message AND the topic has no content anyway */
    /* the router has a better answer for a real question ("how to book" is a
     * booking request, not a menu tap only when nothing understood it) */
    const routerGetsIt =
      intent === "unknown" ||
      intent === "help_locate" ||
      intent === "definition_miss" ||
      intent === "capabilities";
    const asksAboutIt = routerGetsIt || isQuestionLike(clean);
    /* a topic with content is only answered by the registry when the router
     * had nothing better ("how to book" keeps its knowledge answer and its
     * offer to start a booking); a topic without content is always answered
     * honestly, because there is nothing to lose */
    /* Before saying "not written up yet", check that nothing in the approved
     * material already answers it: "informed consent for a procedure" is a
     * consent question that the glossary answers, even though it names a topic
     * we have no entry for. A content answer always wins over a menu. */
    const retrievalAnswersIt = (): boolean => {
      /* the bank and the self-test run the machine without a knowledge dep, so
       * fall back to the same retriever the tool would call */
      const a = deps.knowledge
        ? deps.knowledge(clean, input.lastAssistant ?? null)
        : knowledgeReply(clean, input.lastAssistant ?? null);
      if (!a) return false;
      if (/^(?:I don't have|I don't know|Nothing in the approved material)/i.test(a.text.trim())) {
        return false;
      }
      /* one shared word is not an answer — that is how "how do I take notes"
       * used to come back quoting the lead-time policy. A real answer matches
       * at least two of the question's content terms. */
      const matched = Number((a.debug as { matchedTerms?: number }).matchedTerms ?? 0);
      return matched >= 2;
    };
    const topicAsk = Boolean(
      topicHit &&
        (topicHit.topic.status === "has_content"
          ? topicHit.strength === "exact" && routerGetsIt
          : /* a person naming a topic that has no content gets the honest
             * reply whatever the classifier guessed — "note taking" must not
             * come back as "Sure thing" because it scored as thanks */
            (topicHit.strength === "exact" || asksAboutIt) && !retrievalAnswersIt()),
    );
    if (wantsGroups || menuWord || groupHit || topicAsk) {
      /* the same menu twice in a row is itself a dead end: if the group list
       * was the last thing shown, show topics this time, and the other way
       * round. Both are still registry-driven. */
      const wantsGroupList =
        (wantsGroups || menuWord) && !groupHit && !topicAsk;
      /* "what can you do" always gets the group list — only a bare "options"
       * rotates, because a person repeating a capability question wants the
       * same map, not a different one */
      const alwaysGroups = wantsGroups;
      const reg = wantsGroupList
        ? alwaysGroups
          ? groupsReply()
          : state.lastMenu === "groups"
          ? fallbackMenu({
              conversationId: input.conversationId ?? "",
              turn: state.turn,
              lastEntryIds: recentEntryIds(),
              offered: state.seenTopics,
            })
          : groupsReply()
        : registryTurn({
            text: clean,
            conversationId: input.conversationId ?? "",
            turn: state.turn,
            lastEntryIds: recentEntryIds(),
            offered: state.seenTopics,
          });
      if (reg) {
        slotUnderstood = true;
        state.unansweredUnknowns = 0;
        state.lastMenu =
          reg.action === "topic_groups"
            ? "groups"
            : reg.action.startsWith("topic_group:")
              ? reg.action
              : "topics";
        if (reg.topicRequest) {
          topicRequest = {
            id: reg.topicRequest.id,
            status: reg.topicRequest.status,
            label: reg.topicRequest.label,
          };
          /* never offer a topic that just dead-ended again this session */
          if (!state.seenTopics.includes(reg.topicRequest.id)) {
            state.seenTopics.push(reg.topicRequest.id);
          }
        }
        push({
          step: "build_reply",
          action: reg.action,
          durationMs: 0,
          success: true,
          ...(reg.topicRequest ? { note: `topic=${reg.topicRequest.id}` } : {}),
        });
        /* a topic answer behaves like any other entry answer: it counts for
         * repeat detection, and "next" may continue inside its file */
        if ("entryId" in reg && reg.entryId) {
          const answered = getKnowledge().entries.find((e) => e.id === reg.entryId);
          if (answered) {
            state.recentAnswers.push({ kind: "entry", id: answered.id, turn: state.turn });
            const siblings = getKnowledge().entries.filter((e) => e.fileId === answered.fileId);
            state.continuation = {
              fileId: answered.fileId,
              index: siblings.findIndex((e) => e.id === answered.id),
            };
          }
        }
        return {
          kind: "reply",
          text: reg.text,
          action: reg.action,
          ...(reg.quickReplies ? { quickReplies: reg.quickReplies } : {}),
        };
      }
    }
    return null;
  };

  while (terminal === null) {
    if (iterations >= maxSteps) {
      push({
        step: "choose_action",
        action: "step_cap",
        durationMs: 0,
        success: true,
        note: `cap=${maxSteps}`,
      });
      terminal = await executeHandoff(
        "step_cap_reached",
        "Sorry — we've gone in circles and I don't want to keep you stuck.",
      );
      break;
    }

    // choose
    const tChoose = Date.now();
    let decision: Decision;
    /* R9: the registry answers before the intent router does — "note taking"
     * is a topic request even when the classifier would call it a negative or
     * an unknown. It declines (null) whenever a flow is running. */
    const regDecision: Decision | null = lastTool ? null : registryDecision();
    if (regDecision) {
      decision = regDecision;
    } else if (lastTool) {
      const consumed = lastTool;
      lastTool = null;
      const handled = await consume(consumed);
      decision = handled ?? (await routeTurn(null));
    } else {
      decision = await routeTurn(null);
    }
    iterations++;
    push({
      step: "choose_action",
      action: decision.action,
      tool: decision.kind === "tool" ? decision.tool : undefined,
      intent,
      durationMs: Date.now() - tChoose,
      success: true,
    });

    if (decision.kind === "reply") {
      terminal = decision.text;
      terminalAction = decision.action;
      if (decision.quickReplies?.length) terminalButtons = decision.quickReplies;
      break;
    }

    if (decision.kind === "handoff") {
      terminal = await executeHandoff(decision.reason, decision.apology);
      break;
    }

    // tool execution with retry-once
    const tExec = Date.now();
    const args = decision.args;
    let result = await callTool(decision.tool, args, toolCtx);
    let attempts = 1;
    let attemptNote = `attempt=1`;
    if (!result.ok) {
      push({
        step: "execute",
        tool: decision.tool,
        action: decision.action,
        durationMs: Date.now() - tExec,
        success: false,
        note: attemptNote,
      });
      while (!result.ok && attempts <= retryLimit) {
        attempts += 1;
        const tRetry = Date.now();
        result = await callTool(decision.tool, args, toolCtx);
        push({
          step: "execute",
          tool: decision.tool,
          action: decision.action,
          durationMs: Date.now() - tRetry,
          success: result.ok,
          note: `attempt=${attempts}`,
        });
      }
    } else {
      push({
        step: "execute",
        tool: decision.tool,
        action: decision.action,
        durationMs: Date.now() - tExec,
        success: true,
        note: attemptNote,
      });
    }

    if (!result.ok) {
      push({
        step: "check_result",
        tool: decision.tool,
        durationMs: 0,
        success: false,
      });
      /* R1-FIX: say what actually happened. A booking that could not be
       * written must never read as "booked" — and the rest of the chat keeps
       * working, because only this turn ended. */
      terminal = await executeHandoff(
        "tool_failed",
        decision.tool === "create_booking"
          ? "I couldn't save that booking — please treat it as NOT booked yet. Your details are still on this screen; I've asked the team to pick it up, and you can try again in a moment."
          : "Sorry — that didn't work on my side, and I don't want to guess. I've passed this to the team.",
      );
      break;
    }

    push({
      step: "check_result",
      tool: decision.tool,
      durationMs: 0,
      success: true,
    });
    lastTool = { name: decision.tool, result, decision };
  }

  /* ---------- helpers used by the loop ---------- */
  async function routeTurn(
    _last: null,
  ): Promise<Decision> {
    /* Phase R1 (task 4): an emergency phrase jumps every other rule — it says
     * what to do now, files ONE ticket, and never repeats the apology. */
    const emergency = detectEmergency(clean);
    if (emergency) {
      push({
        step: "build_reply",
        action: `safety_emergency:${emergency.id}`,
        durationMs: 0,
        success: true,
      });
      if (state.handoffState === "open") {
        return {
          kind: "reply",
          text: emergencyReply(),
          action: "safety_emergency",
          fullText: true,
        };
      }
      return {
        kind: "handoff",
        reason: `emergency:${emergency.id}`,
        apology: emergencyReply(),
        action: "safety_emergency",
      };
    }

    /* Phase 3C (fix 5): leaving the handoff state — "never mind" /
     * "continue" / "talk to bot" mark it user-resumed and clear counters,
     * then the message is processed normally (a clear question is answered). */
    if (state.handoffState === "open") {
      const resumed =
        /\bnever ?mind\b|\bnevermind\b|\bcontinue\b|\btalk to bot\b/.test(
          normalize(clean),
        );
      if (resumed) {
        state.handoffState = "user_resumed";
        state.unansweredUnknowns = 0;
        state.unknownCount = 0;
        state.frustrationCount = 0;
        push({
          step: "update_session_state",
          action: "handoff_user_resumed",
          durationMs: 0,
          success: true,
        });
      }
    }

    /* R11: the question on screen outranks a missing flow state.
     *
     * Manual QA: the bot asked "What do you need — an on-site, phone, or video
     * interpreter?", the reply "Video" was answered with the How-to-Book
     * article. That happens whenever the booking state did not survive the turn
     * (a reload, an expired session, a second tab). The question is still on
     * screen, so a bare setting word resumes the booking instead of becoming a
     * knowledge query. */
    if (state.flow === "none" && input.lastAssistant) {
      const serviceWord = SERVICE_QUESTION.test(input.lastAssistant)
        ? bareServiceWord(clean, now)
        : null;
      if (serviceWord) {
        state.flow = "booking";
        state.fields = { service: serviceWord.service };
        if (serviceWord.setting) state.fields.setting = serviceWord.setting;
        state.fieldAttempts = {};
        state.awaiting = "none";
        push({
          step: "route_precedence",
          action: "resume_booking_from_question",
          durationMs: 0,
          success: true,
          note: serviceWord.service,
        });
        const next = firstMissingField(state.fields);
        return next === "none" ? askField("language", "Understood.") : askField(next, "Understood.");
      }
      const langAnswer = LANGUAGE_QUESTION.test(input.lastAssistant)
        ? findLanguageMentions(clean)
        : [];
      if (langAnswer.length > 0 && isBareLanguageOnly(clean, langAnswer.map((m) => m.raw))) {
        state.flow = "booking";
        state.fields = {};
        state.fieldAttempts = {};
        state.awaiting = "none";
        push({
          step: "route_precedence",
          action: "resume_booking_from_question",
          durationMs: 0,
          success: true,
          note: "language",
        });
        /* the language turn then runs through the normal booking path */
        return idleTurn();
      }
    }

    /* R11: "no i need that" is not a no.
     *
     * It arrives right after "I don't have French interpreters confirmed yet":
     * the person is disagreeing with the limitation, not cancelling the request.
     * Read as a plain negative it ended in "No worries — anything else I can
     * help with?" and the language in hand was silently dropped. */
    if (
      state.flow === "none" &&
      isNeedAfterNo(clean) &&
      typeof (state.fields as { language?: string }).language === "string" &&
      Boolean((state.fields as { language?: string }).language)
    ) {
      push({
        step: "route_precedence",
        action: "need_after_no",
        durationMs: 0,
        success: true,
        note: String((state.fields as { language?: string }).language),
      });
      return idleTurn();
    }

    /* R11: a language turn belongs to the language answer, not to the knowledge
     * matcher. "what about spanish" was read as an ellipsis on the last topic and
     * ended in "I didn't follow that one"; "i mean japanese" likewise. The block
     * that answers it lives in idleTurn(), which asks for the other half of the
     * pair and keeps the registry as the only source of truth. */
    if (state.flow === "none") {
      const lead = stripLanguageLead(clean);
      const mentions = findLanguageMentions(lead.text);
      /* A confirmed language can start a booking ("do you have interpreters for
       * bengali" asks for one); an unconfirmed one is answered from the
       * registry, because that answer is the useful one ("do you support
       * french" -> requestable, here is how). */
      const anyUnconfirmed = mentions.some((m) => m.entry.status !== "supported");
      if (
        mentions.length > 0 &&
        (lead.kind !== "plain" ||
          isBareLanguageOnly(lead.text, mentions.map((m) => m.raw)) ||
          (anyUnconfirmed && isColdStartLanguageAsk(lead.text)))
      ) {
        push({
          step: "route_precedence",
          action: "language_turn",
          durationMs: 0,
          success: true,
          note: mentions.map((m) => m.label).join(", "),
        });
        return idleTurn();
      }
    }

    /* Phase 3B (fix 8): style feedback works everywhere, even mid-flow */
    if (intent === "meta_style") {
      const style = pickStyle(clean);
      state.style = style;
      const casual =
        clean.length > 0 && clean === clean.toLowerCase() && /[a-z]/.test(clean);
      const ack = styleAck(casual, input.lastAssistant);
      const body = state.lastKnowledge
        ? "\n\n" + applyStyle(state.lastKnowledge.text, style)
        : "\n\nWhat would you like me to answer again?";
      tone = casual ? "casual" : "formal";
      push({
        step: "update_session_state",
        action: `set_style:${style}`,
        durationMs: 0,
        success: true,
      });
      return { kind: "reply", text: ack + body, action: "set_style" };
    }

    /* Phase 3B (fix 5): continuation words continue the last answer */
    if (isContinuationWord(normalize(clean)) && state.flow === "none") {
      intent = "continuation";
      confidence = 0.95;
      matchedPattern = "continuation-word";
      const cont = state.continuation;
      if (cont) {
        const entries = getKnowledge().entries.filter(
          (e) => e.fileId === cont.fileId,
        );
        const next = entries[cont.index + 1];
        if (next) {
          state.continuation = { fileId: cont.fileId, index: cont.index + 1 };
          let text = `${next.answer}\n\nSource: ${next.fileTitle}`;
          const defs = excludedDefs();
          if (defs.length) text = stripMentions(text, defs) ?? EXCLUDED_FALLBACK;
          if (state.style) text = applyStyle(text, state.style);
          state.recentAnswers.push({
            kind: "entry",
            id: next.id,
            turn: state.turn,
          });
          push({
            step: "build_reply",
            action: "continue_answer",
            durationMs: 0,
            success: true,
            note: next.id,
          });
          return { kind: "reply", text, action: "continue_answer" };
        }
      }
      /* R9 §2: with nothing to continue, show the menu — one sentence and four
       * to six topics that actually have content, rotated, plus "Something
       * else". Never two options typed into the sentence. */
      const menu = fallbackMenu({
        conversationId: input.conversationId ?? "",
        turn: state.turn,
        lastEntryIds: recentEntryIds(),
        offered: state.seenTopics,
        exhausted: Boolean(cont),
      });
      push({
        step: "build_reply",
        action: "continuation_exhausted",
        durationMs: 0,
        success: true,
      });
      return {
        kind: "reply",
        text: menu.text,
        action: "continuation_exhausted",
        ...(menu.quickReplies ? { quickReplies: menu.quickReplies } : {}),
      };
    }

    /* Phase 3B (fix 6): match the next message against the last offers */
    if (state.lastOffers) {
      const offers = state.lastOffers;
      state.lastOffers = null;
      const matched = matchOffer(clean, offers);
      if (matched) {
        push({
          step: "build_reply",
          action: "offer_follow",
          durationMs: 0,
          success: true,
          note: matched.label,
        });
        return {
          kind: "tool",
          tool: "search_knowledge",
          args: { query: matched.query },
          action: "offer_follow",
          ...(state.flow !== "none" ? { backSuffix: followLine() } : {}),
        };
      }
    }

    /* Phase 4 (task 6): ellipsis / pronoun follow-ups + repeat requests */
    if (state.flow === "none") {
      /* R6.4 (4B): a setting word ("phone", "video", "clinic") is answered
       * from the entry that lists the settings, which is the one entry that
       * actually defines them. Otherwise BM25 ranks "Modes of interpreting"
       * first and the user gets consecutive/simultaneous/sight translation
       * when they asked about a phone session. */
      const settingWord = /^\s*(?:and\s+|what about\s+)?(phone|video|on-?site|clinic|hospital|telehealth)\s*\??\s*$/i.exec(
        clean,
      );
      if (settingWord && state.flow === "none") {
        return {
          kind: "tool",
          tool: "search_knowledge",
          args: { query: "what settings can i choose for a booking" },
          action: "ellipsis",
        };
      }

      const eq = ellipsisQuery(clean, state.lastKnowledge?.query ?? null);
      /* R6.4 (4B): "what about phone?" must not answer with whatever entry is
       * merely nearby. If the approved material says nothing about the thing
       * being asked about, say that and offer the action instead of a confident
       * answer to a different question. */
      if (eq) {
        push({
          step: "build_reply",
          action: "ellipsis_query",
          durationMs: 0,
          success: true,
          note: eq,
        });
        /* R10: the coverage gate measures a question against the words the
         * person typed. For an ellipsis the words typed ARE "what does that
         * mean", which covers nothing — the rewritten question is the subject,
         * so that is what retrieval must measure. (A topic expansion does the
         * opposite: "What does interpreter introduction mean?" arrives with the
         * topic title bolted on, and the honest measure is the user's words.) */
        toolCtx.currentUserText = eq;
        return {
          kind: "tool",
          tool: "search_knowledge",
          args: { query: eq },
          action: "ellipsis",
        };
      }
      if (REPEAT_REQUEST.test(normalize(clean)) && !state.lastKnowledge) {
        return {
          kind: "reply",
          text: "There's nothing to repeat yet — ask me something and I'll say it again on request.",
          action: "repeat_nothing",
        };
      }
      if (REPEAT_REQUEST.test(normalize(clean)) && state.lastKnowledge) {
        const lead = /\b(?:shorter|briefly|in short|summary)\b/i.test(clean)
          ? "In short:"
          : "Here it is again:";
        /* R6.4: a repeat is the first sentence plus its Source line, not the
         * whole answer again — "repeat" means "say the point once more". */
        const sourceLine = (state.lastKnowledge.text.match(/\n\nSource: [^\n]+/) ?? [""])[0];
        const body = `${firstSentence(state.lastKnowledge.text)}${sourceLine}`;
        /* A lead-in that pushes the repeat past the length of the original is
         * not a shorter repeat — the short answer is already one sentence, so
         * the lead-in is dropped rather than the sentence. */
        const shorter =
          `${lead} ${body}`.length < state.lastKnowledge.text.length
            ? `${lead} ${body}`
            : body;
        state.lastKnowledge = { ...state.lastKnowledge, text: body };
        intent = "meta_style";
        confidence = 0.95;
        matchedPattern = "repeat-request";
        push({
          step: "build_reply",
          action: "repeat_answer",
          durationMs: 0,
          success: true,
        });
        return { kind: "reply", text: `${lead} ${shorter}`, action: "repeat_answer" };
      }
    }

    if (state.flow === "booking") {
      /* R2.6 (4B): "no I meant phone" corrects the value the user just gave,
       * instead of being echoed back as "Still on this one". */
      /* A correction only wins if the fragment actually carries a bookable
       * value. "i mean parastamol" is a drug question mid-booking, not a slot. */
      const correctionProbe = stripCorrection(clean);
      let correction: string | null = null;
      if (correctionProbe) {
        /* R12: the fragment after "i mean" is judged with the language slot
         * open. "i mean i need french" carries a language and nothing else, and
         * probing it only when the language question happened to be on screen
         * threw it away — the message then went to the knowledge miss and a
         * term was filed for the words "i need french". */
        const probe = extractSlots(correctionProbe, now, {
          expectsLanguage: state.awaiting === "language",
        });
        if (Object.keys(probe.slots).length > 0 || probe.issues.length > 0) {
          correction = correctionProbe;
        }
      }
      /* R12: a correction retracts the language answer; it does not pair with
       * it. "i mean japanese" after "french" used to ask the team for "French
       * and Japanese", and "i mean i need french" was not a correction at all —
       * it went to the knowledge miss, filed a term for the words "i need
       * french", and repeated the service question. The half-pair is dropped
       * here so the resolver treats the new name as a fresh answer and asks for
       * its partner instead of inventing one. */
      const correctionLead = correction ? stripLanguageLead(clean) : null;
      const correctionMentions =
        correctionLead && correctionLead.kind === "correction"
          ? findLanguageMentions(clean)
          : [];
      /* Only a language ANSWER is retracted. "i mean parastamol" inside a
       * booking is a drug question (the golden transcript says so), and it must
       * not be read as a correction of a slot it never filled. */
      const awaitingLanguage = state.awaiting === "language";
      const hadLanguageSlot =
        typeof (state.fields as { language?: string }).language === "string" &&
        Boolean((state.fields as { language?: string }).language);
      const correctionReplacesLanguage =
        correctionMentions.length === 1 &&
        isHingedLanguageOnly(
          correctionLead?.text ?? "",
          correctionMentions.map((m) => m.raw),
        ) &&
        state.awaiting !== "language_on_request" &&
        (awaitingLanguage || hadLanguageSlot);
      if (correctionReplacesLanguage) {
        delete state.fields.language;
        delete state.fields.languageSupported;
        delete state.fields.languageStatus;
        delete state.fields.languageEcho;
        delete state.fields.languageDefaulted;
        delete state.fields.languageOnRequest;
        delete state.fields.languageOnRequestNames;
        delete state.fieldAttempts.language;
        state.awaiting = "language";
      }
      const slotSource = correction ?? clean;
      if (correction) state.correctionApplied = true;
      /* R10: a bare language name inside the flow is a language, whichever
       * question is open. "i need to book" then "french" used to answer
       * "I didn't follow that one" and re-ask the service question, throwing
       * the language away. */
      const bookingMentions = findLanguageMentions(clean);
      const bareLanguageInFlow =
        bookingMentions.length > 0 &&
        isBareLanguageOnly(clean, bookingMentions.map((m) => m.raw));
      const expectsLanguageNow = state.awaiting === "language" || bareLanguageInFlow;
      const hadLanguage =
        typeof (state.fields as { language?: string }).language === "string" &&
        Boolean((state.fields as { language?: string }).language);
      /* R11: the partner that was asked for. "french" asked "which other
       * language?", so "english" has to complete THAT pair — the resolver alone
       * would pair English with the configured default and quietly drop French. */
      const pendingSingle =
        hadLanguage &&
        state.awaiting === "language" &&
        !/\band\b/i.test(String(state.fields.language)) &&
        !/\bto\b/i.test(String(state.fields.language))
          ? String(state.fields.language)
          : null;
      const pendingMentions = pendingSingle ? findLanguageMentions(clean) : [];
      /* R12: "i mean japanese" retracts the language; it does not pair with it.
       * The correction hinge says the previous answer was wrong, so the new
       * name REPLACES the half-pair rather than completing it ("Got it: French
       * and Japanese" for a message that said "i mean japanese"). */
      const flowLead = stripLanguageLead(clean);
      const completesPendingPair =
        pendingSingle !== null &&
        pendingMentions.length === 1 &&
        pendingMentions[0]!.entry.english_name !== pendingSingle &&
        flowLead.kind !== "correction";
      const { slots, issues } = completesPendingPair
        ? extractSlots(`${pendingSingle} and ${pendingMentions[0]!.raw}`, now, {
            expectsLanguage: true,
            expectsContact: false,
          })
        : extractSlots(slotSource, now, {
            expectsLanguage: expectsLanguageNow,
          });
      /* R12: the same language twice is half a pair, not a pair.
       * "french" asked "which other language?"; answering "french" again used
       * to complete the pair with the configured default and offer the team
       * "French and Bengali" — a second language nobody named. The question is
       * still open, so ask it again with the same words. */
      const restatedSingle =
        pendingSingle !== null &&
        !correctionReplacesLanguage &&
        bookingMentions.length === 1 &&
        (bookingMentions[0]!.entry.english_name === pendingSingle ||
          bookingMentions[0]!.label === pendingSingle) &&
        state.awaiting !== "language_on_request";
      if (restatedSingle) {
        const extra = extractSlots(clean, now, { expectsLanguage: false });
        const others = Object.keys(extra.slots).filter((k) => !k.startsWith("language"));
        if (others.length === 0 && extra.issues.length === 0) {
          const entry = bookingMentions[0]!.entry;
          state.flow = "booking";
          state.awaiting = "language";
          const q = partnerQuestion(entry.english_name, entry);
          state.pendingQuestion = q;
          return { kind: "reply", text: q, action: "ask_for_field:language" };
        }
      }
      const partnerAsk = partnerAskForDefault(slots, slotSource, hadLanguage);
      if (partnerAsk) return partnerAsk;
      const isCommandish =
        START_OVER.test(normalize(clean)) ||
        BARE_CANCEL.test(normalize(clean)) ||
        BACK.test(normalize(clean)) ||
        /\bchange\s+[a-z]+/.test(normalize(clean)) ||
        CONTINUE.test(normalize(clean)) ||
        (state.awaiting === "confirm" && (AFFIRM.test(normalize(clean)) || NEG.test(normalize(clean)))) ||
        ((state.awaiting === "urgent" || state.awaiting === "urgent_later") &&
          (AFFIRM.test(normalize(clean)) || NEG.test(normalize(clean)))) ||
        (state.awaiting === "duration" && AFFIRM.test(normalize(clean))) ||
        (state.awaiting === "timezone" &&
          (AFFIRM.test(normalize(clean)) || /^skip\b/i.test(normalize(clean)))) ||
        (state.awaiting === "setting" &&
          (AFFIRM.test(normalize(clean)) || NEG.test(normalize(clean)))) ||
        // Phase 3E (D.2): a question is not an answer — specialty/notes only
        // swallow text that does not look like a question of its own.
        (state.awaiting === "specialty" && !isQuestionLike(clean)) ||
        (state.awaiting === "notes" && !isQuestionLike(clean)) ||
        (state.awaiting === "alternative" && parseTime(clean, now) !== null) ||
        state.awaiting === "language_on_request" ||
        state.awaiting === "human_offer" ||
        (state.awaiting === "contact" &&
          (CONTACT_REFUSAL.test(normalize(clean)) || REFUSE_BOTH.test(normalize(clean)))) ||
        (FILLER.test(normalize(clean)) && Boolean(state.pendingQuestion)) ||
        /* R6.4: "repeat", "help" and "i'm stuck" are about the conversation.
         * They are not off-topic questions, so they must reach bookingTurn —
         * which answers them and puts the open question back. */
        REPEAT_REQUEST.test(normalize(clean)) ||
        /^i'?m\s+(?:stuck|lost|confused)\b/.test(normalize(clean)) ||
        (HELP_REQUEST.test(normalize(clean)) && !HELP_HAS_TASK.test(clean)) ||
        Boolean(correction) ||
        Object.keys(slots).length > 0 ||
        issues.length > 0;
      /* R6.4: "what about phone?" mid-booking is a question about the
       * settings, not a new service. It parsed as a service slot, so the flow
       * swallowed it and re-asked the date without answering. A what-about
       * question about a setting is answered, then the date question returns. */
      const settingQuestion =
        /\b(?:what|how)\s+about\b[^?]*\b(?:phone|video|on-?site|clinic|hospital|telehealth)\b/i.test(
          clean,
        );
      if (settingQuestion) return offTopicDecision();
      /* Live transcript, turn 4 — "is the interpreter are certified and
       * qualified for interpretation" asked in the middle of a booking. It is a
       * question about the service, not an answer to "on-site, phone or video?",
       * so it goes to the approved material (which may honestly abstain) and the
       * open question comes back. It must never become "Great — I can set that
       * up." */
      if (looksLikeServiceQuestion() && Object.keys(slots).length === 0) {
        return serviceQuestionDecision();
      }
      /* R7 A5: "what is" with no term is a slip, not an answer to the service
       * question — it must not become "I don't know What as an interpreting
       * language". Ask for the term, then put the question back. */
      if (/^(?:what\s+is|what's|whats|what\s+does|what\s+are|explain|define|definition\s+of|tell\s+me\s+about)[\s?.!]*$/i.test(clean.trim())) {
        return offTopicDecision();
      }
      /* R12: a language answer wearing a hinge — "i mean i need french",
       * "what about spanish", "actually japanese" — inside a booking.
       *
       * `stripCorrection` only knows a fragment after "i mean", so
       * "i need french" was probed with the language slot NOT expected, matched
       * nothing, and the whole message went to the knowledge miss — "I don't
       * have an entry for “i need french” yet" — with the service question
       * repeated underneath. The language was dropped and a term was invented
       * for the team's review queue. Read the hinge off with the language slot
       * expected, and pass the fragment that carries the language. */
      const bookingLead = stripLanguageLead(clean);
      const leadMentions =
        bookingLead.kind === "plain" ? [] : findLanguageMentions(clean);
      const leadLanguageTurn =
        bookingLead.kind !== "plain" &&
        leadMentions.length > 0 &&
        isHingedLanguageOnly(bookingLead.text, leadMentions.map((m) => m.raw)) &&
        state.awaiting !== "language_on_request";
      if (leadLanguageTurn) {
        const { slots: pairSlots, issues: pairIssues } = extractSlots(
          pendingSingle
            ? `${pendingSingle} and ${leadMentions[0]!.raw}`
            : bookingLead.text,
          now,
          { expectsLanguage: true },
        );
        const askDefault = partnerAskForDefault(pairSlots, bookingLead.text, hadLanguage);
        if (askDefault) return askDefault;
        if (pairIssues.length > 0) return bookingTurn(null);
        if (Object.keys(pairSlots).length > 0) {
          mergeSlots(pairSlots);
          state.flow = "booking";
          const prompt = languagePrompt(pairSlots, true);
          if (prompt) return prompt;
          const nextMissing = firstMissingField(state.fields);
          return nextMissing === "none" ? askField("language") : askField(nextMissing);
        }
      }
      if (!isCommandish) {
        return offTopicDecision();
      }
      return bookingTurn(null);
    }
    if (state.flow === "cancel_lookup") {
      const n = normalize(clean);
      const hasId = /\bBK-[A-Za-z0-9-]+\b/.test(clean);
      const { slots } = extractSlots(clean, now);
      const isCommandish =
        START_OVER.test(n) ||
        BARE_CANCEL.test(n) ||
        BACK.test(n) ||
        (state.awaiting === "cancel_confirm" && (AFFIRM.test(n) || NEG.test(n))) ||
        hasId ||
        Boolean(slots.email || slots.phone) ||
        state.awaiting === "cancel_id" ||
        state.awaiting === "cancel_contact";
      if (!isCommandish) {
        return offTopicDecision();
      }
      return cancelTurn(null);
    }
    if (state.flow === "lookup") {
      const n = normalize(clean);
      const { slots } = extractSlots(clean, now);
      const isCommandish =
        START_OVER.test(n) ||
        BARE_CANCEL.test(n) ||
        BACK.test(n) ||
        /\bchange\s+[a-z]+/.test(n) ||
        /\bBK-[A-Za-z0-9-]+\b/i.test(clean) ||
        Boolean(slots.email || slots.phone) ||
        state.awaiting === "lookup_id" ||
        state.awaiting === "lookup_contact" ||
        state.awaiting === "lookup_change";
      if (!isCommandish) {
        return offTopicDecision();
      }
      return lookupTurn(null);
    }
    return idleTurn();
  }

  async function consume(
    consumed: { name: string; result: ToolResult; decision: Decision },
  ): Promise<Decision | null> {
    const r = consumed.result;
    if (consumed.name === "search_knowledge") {
      if (r.ok && r.data.continue === true) {
        return null; // loop-prone path; the step cap catches it
      }
      if (r.ok && r.data.found && typeof r.data.reply === "string") {
        const dbg = r.data.debug as KnowledgeAnswer["debug"] | null;
        if (dbg) retrieval = dbg;
        let text = r.data.reply as string;

        /* R2.7: retrieval always returns *something*. For the two routes that
         * exist to answer a question (definition, knowledge_question), an entry
         * that shares no content word with the question is not an answer — it is
         * the same canned paragraph for every row. Say we do not have it. */
        /* R3: one coverage gate, measured by the retriever, replaces the
         * hand-rolled "does the answer text contain a 5-character stem of some
         * word in the question" test that used to live here.
         *
         * That test answered "what does confidentiality mean?" with "I don't
         * have that term" because the entry is TITLED Confidentiality but never
         * repeats the word in its answer, and it passed boilerplate paragraphs
         * that happened to share a stem. The retriever now reports `overlap`:
         * the share of the question's own content words the served entry
         * covers, unresolved words included. Half is the bar (the brief's
         * wording). Below it, say we do not have it. */
        /* Every route that lands a knowledge entry on the user goes through
         * this gate — not just the two that were listed before. "Give me a
         * short, patient-friendly explanation of hypertension" came in through
         * the generic `retrieve` action and served the Services boilerplate
         * 604 times; the gate only knew about definition_lookup and
         * knowledge_question. Only an explicit continuation of the previous
         * answer skips it: there the subject is the previous turn, not this
         * sentence. */
        const gateExempt = new Set(["continue_answer", "ellipsis"]);
        if (
          consumed.decision.kind === "tool" &&
          !gateExempt.has(consumed.decision.action ?? "") &&
          dbg &&
          !coverageSufficient({
            overlap: dbg.overlap,
            matchedTerms: dbg.matchedTerms ?? dbg.overlap,
            contentTerms: dbg.contentTerms ?? 1,
          })
        ) {
          definitionMiss = true;
          push({
            step: "build_reply",
            action: "knowledge_relevance_miss",
            durationMs: 0,
            success: true,
            note: `overlap ${dbg.overlap} (${dbg.matchedTerms ?? "?"}/${dbg.contentTerms ?? "?"})`,
          });
          return {
            kind: "reply",
            text:
              intent === "definition" && definitionQuery
                ? definitionMissReply(definitionQuery)
                : knowledgeMissReply(original),
            action: "knowledge_miss",
          };
        }

        /* P0 / 16.4: a place question answered by an entry that says nothing
         * about a place is not an answer. "where are you based" used to get the
         * bot's self-description, which is true of the bot and silent about
         * where anything is. The honest reply is the miss, with a human offer. */
        if (isPlaceQuestion(clean) && !PLACE_WORDS.test(text)) {
          /* 16.4 — the answer is in the approved material, but it answers a
           * different question than the one asked: VoxRelay is a remote
           * platform, so there IS no office in the source. Say what the source
           * says, say plainly that no address is in it, and offer the team.
           * Nothing here is new content: the first sentence is `about.md`'s own
           * sentence, the second is a statement about this knowledge base. */
          const place = placeAnswerReply();
          if (place) return place;
          definitionMiss = true;
          return {
            kind: "reply",
            text: knowledgeMissReply(original),
            action: "knowledge_miss",
          };
        }

        /* Phase 3B (fix 9): terminology must land on the glossary — but a
         * Phase 4 ellipsis answer ("what does that mean?" after a knowledge
         * turn) answers the context entry directly. */
        if (
          intent === "terminology_request" &&
          consumed.decision.action !== "ellipsis" &&
          dbg &&
          !String(dbg.entryId ?? "").startsWith("glossary#")
        ) {
          state.awaitingTerm = true;
          const d0 = decideReply({
            currentMessage: clean,
            historyUserMessages: history,
            lastAssistantReply: input.lastAssistant,
            ...localeOpts,
          });
          if (d0.usedLocale) usedTranslatedVariant = true;
          return { kind: "reply", text: d0.text, action: "ask_for_term" };
        }

        /* Phase 3B (fix 4): repeat detection on knowledge entries */
        const entryId = dbg ? String(dbg.entryId) : "";
        const isContinuationAnswer = consumed.decision.action === "continue_answer";
        let c = 0;
        if (entryId) {
          c = repeatCount(state.recentAnswers, "entry", entryId, state.turn);
          if (c >= 2) text = REPEAT_THIRD;
          else if (c === 1) text = toSteps(text);
          else if (state.style) text = applyStyle(text, state.style);
          state.recentAnswers.push({ kind: "entry", id: entryId, turn: state.turn });
        }

        /* remember the full answer for later style re-answers (fix 8) */
        if (entryId && c === 0) {
          state.lastKnowledge = {
            query: clean,
            text: (r.data.reply as string),
            turn: state.turn,
          };
        }

        /* R6.4 (4B): remember what the conversation is about */
        if (state.flow === "none") {
          const stack = state.topicStack ?? [];
          if (stack[stack.length - 1] !== clean) {
            state.topicStack = [...stack, clean].slice(-3);
          }
        }

        /* continuation pointer (fix 5) */
        if (entryId) {
          const fileId = entryId.split("#")[0] ?? "";
          const entries = getKnowledge().entries.filter((e) => e.fileId === fileId);
          const idx = entries.findIndex((e) => e.id === entryId);
          if (fileId && idx >= 0) {
            state.continuation = { fileId, index: idx };
          }
        }
        void isContinuationAnswer;

        /* Phase 3B (fix 2): never mention excluded topics */
        const defs = excludedDefs();
        if (defs.length) {
          const stripped = stripMentions(text, defs);
          text = stripped ?? EXCLUDED_FALLBACK;
        }

        if (consumed.decision.kind === "tool" && consumed.decision.offerBooking) {
          state.knowledgeOffer = true;
          text += "\n\nWant me to start a booking for you? Just say yes.";
        }
        if (consumed.decision.kind === "tool" && consumed.decision.backSuffix) {
          // Phase 3D (change 8): one sentence, then the pending question once.
          // R2.3: never for a closed answer.
          const joined = joinReplies(
            firstSentenceWithSource(text),
            consumed.decision.backSuffix,
          );
          text = joined.text;
          if (joined.dropped) {
            push({
              step: "build_reply",
              action: "composer_dropped_followup",
              durationMs: 0,
              success: true,
              note: joined.dropped.slice(0, 60),
            });
          }
        }
        return { kind: "reply", text, action: "retrieve" };
      }
      /* R2.1: a definition the glossary cannot answer says so, names the term
       * and offers a person. It must never fall through to the keyword scorer's
       * generic variant — that is exactly how "what does side effect mean" used
       * to come back as a dose refusal. */
      if (intent === "definition" && definitionQuery) {
        definitionMiss = true;
        push({
          step: "build_reply",
          action: "definition_miss",
          durationMs: 0,
          success: true,
          note: definitionQuery,
        });
        return {
          kind: "reply",
          text: definitionMissReply(definitionQuery),
          action: "definition_miss",
        };
      }
      if (intent === "knowledge_question") {
        definitionMiss = true;
        push({
          step: "build_reply",
          action: "knowledge_miss",
          durationMs: 0,
          success: true,
        });
        return {
          kind: "reply",
          text: knowledgeMissReply(original),
          action: "knowledge_miss",
        };
      }
      // not found -> fall back to the intent reply (Phase 1 behavior)
      const d = decideReply({
        currentMessage: clean,
        historyUserMessages: history,
        lastAssistantReply: input.lastAssistant,
        ...localeOpts,
      });
      tone = d.tone;
      escalated = d.escalated;
      if (d.usedLocale) usedTranslatedVariant = true;
      const suffix =
        consumed.decision.kind === "tool" ? (consumed.decision.backSuffix ?? "") : "";
      if (intent === "unknown") {
        // Phase 3C (fix 1/3): handoff only after a retrieval miss — and only
        // ONCE per conversation; while it is open, later unknowns get the
        // short notice (no second ticket, no repeated apology).
        if (state.handoffState === "open") {
          push({
            step: "build_reply",
            action: "handoff_notice",
            durationMs: 0,
            success: true,
          });
          return {
            kind: "reply",
            text: handoffNotice() + suffix,
            action: "handoff_notice",
          };
        }
        // Phase 4 (task 5): strong frustration lowers the handoff threshold
        // by one (never below 2) — hand the human over sooner.
        const needed = analyzeSentiment(clean).strong
          ? Math.max(2, assistantConfig.rules.handoffAfter - 1)
          : assistantConfig.rules.handoffAfter;
        if (state.unansweredUnknowns + 1 >= needed) {
          return {
            kind: "handoff",
            reason: "repeated_unrecognized_messages",
            apology: APOLOGY_STICKY,
            action: "handoff",
          };
        }
      }
      let fallback = d.text;
      const defsF = excludedDefs();
      if (defsF.length) fallback = stripMentions(fallback, defsF) ?? EXCLUDED_FALLBACK;
      return { kind: "reply", text: fallback + suffix, action: "reply" };
    }
    if (state.flow === "booking") {
      /* A question about the service asked mid-booking is answered, not turned
       * into a slot. See the transcript test: "is the interpreter are certified
       * and qualified for interpretation" used to come back as "Great — I can
       * set that up." with the setting question again. */
      if (
        state.pendingQuestion &&
        looksLikeServiceQuestion() &&
        Object.keys(extractSlots(clean, now).slots).length === 0
      ) {
        return serviceQuestionDecision();
      }
      return bookingTurn(consumed);
    }
    if (state.flow === "cancel_lookup") return cancelTurn(consumed);
    if (state.flow === "lookup") return lookupTurn(consumed);
    // idle tools other than search_knowledge shouldn't happen
    return null;
  }

  /* ---------- build reply ---------- */
  let outText = terminal ?? "I'm sorry — I couldn't put that together.";
  /* Phase 5: never send the same text twice in a row. A repeated re-ask is a
   * dead end for the user — change the lead-in and keep the question. */
  const prevReply = (input.lastAssistant ?? "").trim();
  /* R6.3: the anti-repeat rewrite is for RE-ASKS. A closed answer that happens
   * to repeat (the third "yes" after a submitted booking) must be sent again
   * unchanged, not dressed up as a fresh question. */
  const isClosedAnswer = state.awaiting === "none" && state.flow === "none";
  if (prevReply && outText.trim() === prevReply && !isClosedAnswer) {
    /* R2.6 (4B): after a correction the old wording ("Still on this one") is a
     * lie — the value did change; the question is still open. */
    const lead = state.correctionApplied ? "Updated. Next:" : REPEAT_LEADS[0]!;
    state.correctionApplied = false;
    /* R7 A4: a complaint answered twice must not become "Still on this one:" —
     * that is the same words again with a prefix, which is what makes people
     * give up. Answer it once more, briefly, and ask the question the other way
     * round (ALT_ASK), so the person sees the point rather than the repetition. */
    /* R7 A4: not only insults — any turn that would repeat the previous reply
     * word for word gets a brief acknowledgement and the question the other way
     * round, when the flow has another wording for it. */
    const complaint = true;
    const alt = ALT_ASK[state.awaiting];
    const acks = ["Understood.", "Got it.", "Fair enough."];
    const body =
      alt !== undefined
        ? `${acks[(state.repeatLeads ?? 0) % acks.length]} ${alt}`
        : (state.pendingQuestion ?? outText);
    outText = (complaint && alt !== undefined ? body : `${lead} ${body}`).trim();
    state.repeatLeads = (state.repeatLeads ?? 0) + 1;
    if (state.repeatLeads % 2 === 0) REPEAT_LEADS.push(REPEAT_LEADS.shift()!);
  }
  // Phase 4 (task 4): non-English input with no translated variant ->
  // English reply plus a short note.
  if (lang !== "en" && !usedTranslatedVariant) {
    outText += "\n\n(Answering in English for now.)";
  }
  /* R2: a definition that the glossary cannot answer is surfaced as its own
   * intent so the review queue picks it up (and so it never counts toward the
   * "I keep not understanding" handoff streak — it is a content gap). */
  if (definitionMiss) intent = "definition_miss";

  /* ---------- R9 §2: no dead ends ----------
   * A reply that ends the turn with nothing to do gets the registry menu —
   * four to six topics that have content, rotated, plus "Something else". The
   * sentence stays what it was (a nudge, a clarify question, an honest miss);
   * only the way forward is new. Replies that already carry their own buttons
   * (a yes/no, "did you mean X or Y?") are left alone. */
  const registryHandled =
    (terminalAction ?? "").startsWith("topic_") || terminalAction === "flow_hold";
  if (!terminalButtons && !registryHandled && locale === "en" && state.flow === "none") {
    const deadEnd =
      intent === "unknown" ||
      definitionMiss ||
      /^(?:I don't have that term|Nothing in the approved material|I don't have that information)/i.test(
        outText.trim(),
      );
    if (deadEnd) {
      const menu = fallbackMenu({
        conversationId: input.conversationId ?? "",
        turn: state.turn,
        lastEntryIds: recentEntryIds(),
        offered: state.seenTopics,
      });
      if (menu.quickReplies) terminalButtons = menu.quickReplies;
    }
  }

  push({
    step: "build_reply",
    action: "final",
    durationMs: 0,
    success: true,
    note: `lang=${lang}${lang !== "en" && !usedTranslatedVariant ? " +en-note" : ""} len=${outText.length}${route ? ` route=${route}` : ""}`,
  });

  state = appendSteps(state, steps);
  // Phase 3C (fix 2): counters reset after ANY confidently understood message
  // (a knowledge answer or a known intent). Gibberish is neutral: it never
  // touches frustration or the handoff counter (unknownCount was already
  // bumped sparsely in phase C). Non-gibberish unknowns without an answer
  // count toward the handoff threshold (decided in consume()).
  if (intent !== "unknown" || retrieval || slotUnderstood) {
    state.unansweredUnknowns = 0;
    state.unknownCount = 0;
    if (intent !== "insult_frustration") state.frustrationCount = 0;
  } else if (!isGibberish(clean)) {
    state.unansweredUnknowns += 1;
  }
  state.lastActiveAt = now.toISOString();
  state = { ...state, lastReply: outText };

  return {
    text: outText,
    state,
    steps,
    ...(terminalButtons ? { quickReplies: terminalButtons } : {}),
    debug: {
      // a definition/knowledge miss is reported as "unknown" so the review queue
      // picks it up; the reason is in the step log
      intent: definitionMiss ? "unknown" : definitionLabel ?? intent,
      confidence,
      matchedPattern,
      tone,
      escalated,
      retrieval,
      iterations,
      rateLimited,
      flow: state.flow,
      awaiting: state.awaiting,
      ...(topicRequest ? { topicRequest } : {}),
    },
  };
}

const LANGUAGE_STATUS_STOP = new Set([
  "language", "languages", "interpreter", "interpreters", "interpreting",
  "request", "requests", "you", "voxrelay", "that", "this", "them", "it",
  "someone", "anyone", "people", "support", "service", "session", "sessions",
]);

/**
 * R2.1 — the glossary entry that literally mentions a term.
 *
 * Word-boundary match on the entry body (and its title), shortest body wins so
 * a one-line definition is not buried inside a long FAQ answer. Returns null
 * when the approved material never uses the term — the caller then answers
 * "I don't have that term yet" instead of serving an unrelated entry.
 */
function termEntry(
  term: string,
): { id: string; title: string; answer: string; fileTitle: string } | null {
  /* R6: the term arrives with its determiner — definitionQuery is "a
   * no-show" — and the first word was then "a", so the heading rule matched
   * any title containing the word "a" and anchored on the wrong entry. */
  const needle = String(term ?? "")
    .trim()
    .toLowerCase()
    .replace(/^(?:a|an|the)\s+/, "");
  if (needle.length < 3) return null;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\b${escaped}s?\\b`, "i");
  const data = getKnowledge();
  /* R6: the heading decides first. "cancellation" is not printed in the
   * heading "Cancelling and rescheduling", so the old literal title test fell
   * through to the body and the shortest entry that mentions the word won —
   * the new Refunds entry — so "what is the cancellation policy" was anchored
   * on "Refunds". A heading that starts with the same six letters names it. */
  const head = (needle.split(/\s+/)[0] ?? needle).replace(/s$/, "");
  const stem = head.slice(0, 6);
  const headedBy = (title: string): boolean =>
    (title.toLowerCase().match(/[a-z]+/g) ?? []).some(
      (w) => w === head || w === needle || (stem.length >= 4 && w.startsWith(stem)),
    );
  const data0 = data.entries;
  /* An exact word in the heading beats a stem match: "interpretation" is
   * printed in "What interpretation is" and only stemmed into "Consecutive
   * interpreting", so the exact match is the entry that defines the term. */
  const exactInTitle = (title: string): boolean =>
    (title.toLowerCase().match(/[a-z]+/g) ?? []).some((w) => w === head || w === needle);
  const headed =
    head.length >= 3
      ? data0
          .filter((e) => headedBy(e.title))
          .sort(
            (a, b) =>
              Number(exactInTitle(b.title)) - Number(exactInTitle(a.title)) ||
              a.answer.length - b.answer.length,
          )
      : [];
  if (headed.length > 0) {
    const bestHeaded = headed[0]!;
    return {
      id: bestHeaded.id,
      title: bestHeaded.title,
      answer: bestHeaded.answer.trim(),
      fileTitle: bestHeaded.fileTitle,
    };
  }
  const hits = data.entries.filter((e) => re.test(e.answer) || re.test(e.title));
  if (hits.length === 0) return null;
  const withTitle = hits.filter((e) => re.test(e.title));
  const pool = withTitle.length > 0 ? withTitle : hits;
  pool.sort((a, b) => a.answer.length - b.answer.length);
  const best = pool[0]!;
  return { id: best.id, title: best.title, answer: best.answer.trim(), fileTitle: best.fileTitle };
}

/** R6.4: someone asking for help, not asking about a topic. */
const HELP_REQUEST =
  /^(?:i\s+)?(?:need|want|would like|could use)\s+(?:some\s+)?help\b|^help(?:\s+me)?\b|^i'?m\s+(?:stuck|lost|confused)\b|^can you help\b/i;
/** "help me book a video interpreter" is a task, not a cry for a menu. */
const HELP_HAS_TASK =
  /\b(?:book|booking|interpreter|interpreters|interpret|schedule|appointment|video|phone|on-?site|language|bengali|hindi|arabic|english|urdu|cancel|my booking)\b/i;

/** "do you support X" / "is X available" — a question about one language. */
const askAboutOneLanguage =
  /\b(?:do you|can you|does voxrelay)\s+(?:support|have|offer|cover)\b|\bis\s+[a-z]+\s+(?:available|supported)\b|\bcan i (?:get|book)\b.*\b(?:in|into)\b/i;

/**
 * Lead-ins used when a re-ask would otherwise repeat the previous text word for
 * word. R6.3 removed "Let me put that differently —" from this list: it was
 * prefixed to replies that had nothing to rephrase, producing
 * "Let me put that differently — Where would you like to start?", a sentence
 * that ends in a dash and says nothing. `npm run lint:replies` now fails any
 * reply that ends in a dash, so it cannot come back.
 */
const REPEAT_LEADS = ["Still on this one:", "Same question:"];

// re-export for convenience in tests / provider
export { normalizeState, freshState };
export type { DialogState };

/* ---------- Phase 3C: sticky-handoff-loop fixes (bug fix only) ---------- */

/** Sticky-handoff apology — shown at most once per conversation (then notices). */
const APOLOGY_STICKY =
  "I'm sorry — I keep not understanding, and I don't want to keep you stuck.";

/** Friendly nudge for inputs with no real words — never a handoff, never frustration. */
/* R9: one example, not a pair of options — the buttons under it offer the
 * topics. "I didn't follow" is allowed here: retrieval found nothing and the
 * message has no recognisable term. */
const GIBBERISH_NUDGE =
  "I didn't catch that. Try a word or two, like \"book\".";

/** Phase 4: human-readable intent label for "Did you mean X or Y?" replies. */
function intentLabel(id: string): string {
  const def = loadIntents().find((i) => i.id === id);
  return def?.label ?? id.replace(/_/g, " ");
}

/* ---------- Phase 4 (task 6): ellipsis / pronoun follow-ups ---------- */

/** Knowledge-term tokens of the last query ("what is interpretation" -> ["interpretation"]). */
function contextTokens(query: string): string {
  const vocab = loadVocab();
  const STOP = new Set([
    "what", "is", "are", "was", "the", "a", "an", "of", "for", "to", "in",
    "on", "my", "your", "i", "you", "we", "it", "that", "this", "do", "does",
    "did", "can", "how", "when", "who", "why", "and", "or", "with", "at", "be",
  ]);
  return query
    .split(/[^a-z0-9]+/)
    .filter((w) => w && vocab.has(w) && !STOP.has(w))
    .join(" ");
}

/**
 * Resolve short follow-ups against the last answer's context:
 *   "what about video?"      -> "video interpretation"   (modes entry)
 *   "and phone?"              -> "phone interpretation"
 *   "how much for that?"      -> "interpretation cost"    (pricing entry)
 *   "what does that mean?"    -> "meaning of interpretation"
 * Returns null when the message isn't an ellipsis follow-up.
 */
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function ellipsisQuery(raw: string, lastQuery: string | null): string | null {
  const n = normalize(raw);
  if (!n) return null;
  const ctx = lastQuery ? contextTokens(lastQuery) : "";
  let m: RegExpMatchArray | null;
  if ((m = n.match(/^what about (.+)$/))) {
    return ctx ? `${m[1]} ${ctx}` : m[1]!;
  }
  if ((m = n.match(/^and ([a-z0-9 ]{1,30})$/))) {
    return ctx ? `${m[1]} ${ctx}` : m[1]!;
  }
  if (/^how much for (that|this|it)$/.test(n)) {
    return ctx ? `${ctx} cost` : "pricing";
  }
  if (/^what does (that|it) mean$/.test(n)) {
    return ctx ? `meaning of ${ctx}` : null;
  }
  return null;
}

/** Phase 4 (task 6): "repeat" resends the last answer, shorter. */
const REPEAT_REQUEST =
  /\b(repeat|say (that|it) again|what did you say|come again|once more|again please)\b/;

function shortenForRepeat(text: string): string {
  const srcMatch = text.match(/\n\nSource: [^\n]+/);
  const source = srcMatch ? srcMatch[0] : "";
  const body = source ? text.slice(0, text.length - source.length) : text;
  const sentences = body.split(/(?<=[.!?])\s+/).filter(Boolean);
  if (sentences.length >= 2) {
    const short = sentences.slice(0, 2).join(" ");
    if (short.length < body.length) return short + source;
  }
  const paras = body.split(/\n\n+/).filter(Boolean);
  if (paras.length >= 2 && paras[0]!.length < body.length) {
    return paras[0]! + source;
  }
  return body; // already short — resend as-is
}
