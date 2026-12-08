/**
 * Slot extraction without an LLM (Phase 3, task 3).
 * Every field present in a single message is extracted; invalid values are
 * reported so the dialog manager can ask ONE field at a time with a reason.
 */
import { assistantConfig } from "../config";
import { normalize } from "../rules/normalize";
import { fuzzyMatch } from "../rules/fuzzy";
import {
  parseDate,
  parseTime,
  isFuture,
  type ParsedDate,
  type ParsedTime,
} from "./datetime";
import { parsePhoneNumberFromString } from "libphonenumber-js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import type { LanguageStatus } from "./languages";
import {
  resolveLanguagePair,
  supportedNames,
  type PairOutcome,
} from "./languagePair";

export type ServiceType = "on-site" | "phone" | "video";

export type BookingFields = {
  service?: ServiceType;
  /** canonical pair label, e.g. "English to Bengali (বাংলা)" */
  language?: string;
  languageSupported?: boolean;
  /** Phase 3E: supported | on_request | unsupported */
  languageStatus?: LanguageStatus;
  /** Phase 3E: the user said yes to a request the team will check */
  languageOnRequest?: boolean;
  /** Phase 3E: sides we still need to confirm (names) */
  languageOnRequestNames?: string[];
  /** Phase 3E: "Got it: English and Bengali." — echoed once on accept */
  languageEcho?: string;
  /**
   * R11: the second language was the configured default, not something the
   * person said ("french" -> "French to Bengali"). The booking flow asks for the
   * partner instead of storing a pair the user never chose.
   */
  languageDefaulted?: boolean;
  date?: string; // yyyy-mm-dd
  dateRaw?: string;
  time?: string; // HH:MM
  timeRaw?: string;
  durationMinutes?: number;
  durationRaw?: string;
  email?: string;
  phone?: string;
  name?: string;
  /** Phase 3D: setting/location (clinic, hospital, telehealth, video, phone) */
  setting?: string;
  /** Phase 3D: broad specialty, optional ("" = asked and skipped) */
  specialty?: string;
  /** Phase D: free-text notes, optional ("" = asked and skipped) */
  notes?: string;
  /** Phase 3D: IANA timezone shown with times in the summary */
  timezone?: string;
  /** Phase 3D: user confirmed the start is urgent (inside lead time) */
  urgent?: boolean;
  /** Phase 3D: lead-time question answered for this booking */
  leadTimeAnswered?: boolean;
  /** Phase 3D: inside lead time, user declined the later slot */
  leadTimeException?: boolean;
};

export type SlotIssue = {
  field: keyof BookingFields;
  /** the value the user provided (sanitized, short) */
  value: string;
  reason: string;
};

export type Extraction = {
  slots: BookingFields;
  issues: SlotIssue[];
};

/**
 * Phase 3E (A.4): languages we can book today. data/languages.yaml is the
 * single source of truth — this is a snapshot of its `status: supported`
 * entries, kept as a named export for existing callers and tests.
 */
export const SUPPORTED_LANGUAGE_NAMES = supportedNames();

/** Phase 3D (change 4): proper email shape (local@domain.tld). */
const EMAIL_RE =
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
const PHONE_RE = /^\+?[\d][\d\s\-()]{7,}\d$/;

/** Strip control characters and cap length — user text is data, never code. */
export function sanitizeUserText(text: string, max = 200): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").slice(0, max);
}

/* R7 A2: the aliases live in dialog/service-aliases.yaml, so "site",
 * "in person", "clinic", "call", "online", "remote" and "zoom" are all the
 * answer to the service question. The inline patterns stay as the fallback for
 * the case where the data file cannot be read — the flow must not lose the
 * three words it has always understood. */
type ServiceAliasTable = Record<ServiceType, string[]>;
let serviceAliases: ServiceAliasTable | null = null;
function loadServiceAliases(): ServiceAliasTable {
  if (serviceAliases) return serviceAliases;
  const fallback: ServiceAliasTable = {
    "phone": ["phone", "call", "telephony", "telephonic"],
    "video": ["video", "telehealth", "tele-health", "virtual", "zoom"],
    "on-site": ["on-site", "onsite", "in person", "in-person", "face to face", "face-to-face"],
  };
  try {
    const raw = readFileSync(
      path.join(process.cwd(), "src", "server", "assistant", "dialog", "service-aliases.yaml"),
      "utf8",
    );
    const doc = parse(raw) as Record<string, unknown>;
    const out: ServiceAliasTable = { "on-site": [], phone: [], video: [] };
    for (const key of ["on-site", "phone", "video"] as ServiceType[]) {
      const list = doc[key];
      if (Array.isArray(list)) {
        out[key] = list.map((v) => normalize(String(v))).filter(Boolean);
      }
    }
    const complete =
      out["on-site"].length > 0 && out.phone.length > 0 && out.video.length > 0;
    serviceAliases = complete ? out : fallback;
    return serviceAliases;
  } catch {
    serviceAliases = fallback;
    return fallback;
  }
}

function matchService(text: string): ServiceType | undefined {
  const aliases = loadServiceAliases();
  const patterns: Array<[RegExp, ServiceType]> = (
    ["on-site", "phone", "video"] as ServiceType[]
  )
    /* longest alias first, so "in person" beats "person" and "on site" beats
     * "site"; the alphabet keeps ties deterministic */
    .map((service) => ({ service, words: [...aliases[service]].sort((a, b) => b.length - a.length || a.localeCompare(b)) }))
    .flatMap(({ service, words }) =>
      words.map(
        (w) =>
          [new RegExp(`\\b${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`), service] as [
            RegExp,
            ServiceType,
          ],
      ),
    );
  let best: { pos: number; service: ServiceType } | null = null;
  for (const [re, service] of patterns) {
    const m = text.match(re);
    if (m && (best === null || (m.index ?? 1e9) < best.pos)) {
      best = { pos: m.index ?? 0, service };
    }
  }
  return best?.service;
}

/**
 * Phase 3E (C): pair extraction, thin wrapper over the registry matcher.
 * Returns the pair value for callers that only need it (the lookup flow).
 */
export function matchLanguagePair(
  text: string,
  opts: { expectsLanguage?: boolean } = {},
): {
  value: string;
  supported: boolean;
  status: LanguageStatus;
  onRequest: string[];
  echo: string;
} | undefined {
  const r = resolveLanguagePair(text, {
    requireCue: !opts.expectsLanguage,
  });
  if (r.kind === "pair") {
    return {
      value: r.value,
      supported: r.status === "supported",
      status: r.status,
      onRequest: r.onRequest,
      echo: r.echo,
    };
  }
  if (r.kind === "unknown") {
    return {
      value: r.raw,
      supported: false,
      status: "unsupported",
      onRequest: [],
      echo: "",
    };
  }
  return undefined;
}

/** Common answers that are not language names and must not become one. */
const NOT_A_LANGUAGE_ANSWER = new Set([
  "yes", "yeah", "yep", "no", "nope", "ok", "okay", "sure", "skip", "next",
  "none", "nothing", "please", "thanks", "help", "book", "booking", "later",
  "same", "other", "another", "any", "both", "default", "whatever", "hello",
  "hi", "hey", "okay", "start", "over", "back", "cancel", "stop", "today",
  "tomorrow", "morning", "evening", "afternoon", "noon", "midnight",
]);

/** One or two bare words that are sitting in the language slot. */
function bareLanguageCandidate(text: string): string | null {
  const words = String(text ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\s-]+/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0 || words.length > 2) return null;
  const joined = words.join(" ");
  if (NOT_A_LANGUAGE_ANSWER.has(joined)) return null;
  if (words.every((w) => NOT_A_LANGUAGE_ANSWER.has(w))) return null;
  const first = words[0]!;
  if (first.length < 3) return null;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

export type LanguageSlotOutcome = {
  /** what happened, for the dialog manager to choose a reply */
  kind: "pair" | "same" | "ambiguous" | "unknown";
  pair?: PairOutcome;
  raw?: string;
  candidates?: string[];
};

/** The language slot itself, with the full result the manager needs. */
export function extractLanguageSlot(
  text: string,
  opts: { expectsLanguage?: boolean } = {},
): LanguageSlotOutcome | null {
  const r = resolveLanguagePair(text, { requireCue: !opts.expectsLanguage });
  switch (r.kind) {
    case "pair":
      return { kind: "pair", pair: r };
    case "same":
      return { kind: "same", raw: r.entry.english_name };
    case "ambiguous":
      return {
        kind: "ambiguous",
        candidates: r.candidates.map((c) => c.english_name),
        raw: r.raw,
      };
    case "unknown":
      return { kind: "unknown", raw: r.raw };
    default:
      return null;
  }
}

/**
 * R6.1: "video, bengali, 20 dec, 14:00, 60, x@y.com" — a bare number in a list
 * of booking details is the duration in minutes. Only accepted when the message
 * already carries at least two other booking slots, so "20" in "20 dec" or a
 * price-like number on its own never becomes a duration.
 */
function matchBareDuration(
  text: string,
  already: { slots: number },
): { minutes: number; raw: string } | undefined {
  if (already.slots < 2) return undefined;
  for (const m of text.matchAll(/(?:^|[\s,;])(\d{2,3})(?=$|[\s,;.]|\s*(?:min|mins|minutes)\b)/gi)) {
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n < 15 || n > 480) continue;
    // a time ("14:00"), a date ("20 dec", "20/12") or a year is not a duration
    const tail = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 12);
    if (/^\s*(?:st|nd|rd|th)\b/i.test(tail)) continue;
    const head = text.slice(Math.max(0, (m.index ?? 0) - 3), m.index ?? 0);
    if (/:\s*$/.test(head)) continue;
    if (/^\s*(?:dec|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov)/i.test(tail)) continue;
    if (/^\s*\/\s*\d/.test(tail)) continue;
    if (n >= 1900 && n <= 2100) continue;
    return { minutes: n, raw: m[1]! };
  }
  return undefined;
}

function matchDuration(text: string): { minutes: number; raw: string } | undefined {
  const hours = text.match(/\b(\d+(?:\.\d+)?)\s*(?:hours?|hrs?)\b/i);
  if (hours) {
    const h = Number(hours[1]);
    if (Number.isFinite(h) && h > 0 && h <= 24) {
      return { minutes: Math.round(h * 60), raw: hours[0] };
    }
  }
  const mins = text.match(/\b(\d+)\s*(?:minutes?|mins?)\b/i);
  if (mins) {
    const m = Number(mins[1]);
    if (Number.isFinite(m) && m > 0 && m <= 24 * 60) {
      return { minutes: m, raw: mins[0] };
    }
  }
  return undefined;
}

function matchEmail(text: string): string | undefined {
  const m = text.match(/\b([^\s@]+@[^\s@]+\.[^\s@]{2,})\b/);
  if (!m) return undefined;
  const value = sanitizeUserText(m[1]!, 120);
  return EMAIL_RE.test(value) ? value : undefined;
}

/** Email-like token that failed validation (for the polite re-ask). */
export function findInvalidEmail(text: string): string | undefined {
  const m = text.match(/\b([^\s@]+@[^\s@]+(?:\.[^\s@]+)?)\b/);
  if (m) {
    const value = sanitizeUserText(m[1]!, 120);
    return EMAIL_RE.test(value) ? undefined : value;
  }
  /* R2.5: "ann@" / "ann@example" have an @ but no valid address around it. The
   * old regex needed text after the @, so these were silently ignored and the
   * field was re-asked with no explanation. */
  const loose = text.match(/(?:^|\s)([^\s@]{1,64}@[^\s]{0,64})(?=[\s,.!?]|$)/);
  if (!loose) return undefined;
  const value = sanitizeUserText(loose[1]!, 120).replace(/[.,!?]+$/, "");
  if (!value.includes("@")) return undefined;
  if (/^(?:email|mail|address|e-mail)$/i.test(value)) return undefined;
  return EMAIL_RE.test(value) ? undefined : value;
}

/**
 * R6.2: does this look like somebody trying to give an email, rather than an
 * ordinary answer to the contact question ("skip", "yes", "no")? A single
 * address-shaped token — letters plus one of . - _ + — with no spaces, or any
 * token containing "@".
 */
export function looksLikeEmailAttempt(text: string): string | undefined {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return undefined;
  if (/^(?:skip|no|none|nothing|yes|ok|okay|please|later|help|email|mail|e-mail|n\/a|na)$/i.test(trimmed)) {
    return undefined;
  }
  const single = trimmed.match(/^[^\s]{4,64}$/);
  if (single) {
    const token = trimmed.replace(/[.,!?]+$/, "");
    if (token.includes("@")) return token;
    if (/^[A-Za-z][A-Za-z0-9._+-]*[A-Za-z0-9]$/.test(token) && /[.\-_+]/.test(token)) return token;
  }
  const inline = trimmed.match(/\b(?:mail|email|e-mail)(?:\s+(?:me|us))?\s+(?:at|is|to)?\s*([^\s]{4,64})/i);
  if (inline?.[1] && !/^(?:is|at|to|me|us|address|please)$/i.test(inline[1])) {
    return inline[1].replace(/[.,!?]+$/, "");
  }
  return undefined;
}

/**
 * R2.5: a date the user states that is already behind us.
 * "yesterday", "last night", "last week" and any full date before today.
 * Returns the phrase so the reply can quote it back.
 */
export function findPastDatePhrase(text: string): string | undefined {
  const lower = text.toLowerCase();
  const phrases = [
    "yesterday",
    "last night",
    "last week",
    "last month",
    "day before yesterday",
    "the day before",
    "this morning",
  ];
  for (const phrase of phrases) {
    const at = lower.indexOf(phrase);
    if (at < 0) continue;
    // "tomorrow" contains no "yesterday"; "the day before yesterday" is matched
    // by its own phrase first, so no overlap handling is needed.
    return phrase;
  }
  return undefined;
}

/** Dates are not phone numbers — skip these shapes. */
const NOT_A_PHONE =
  /^(?:\d{4}-\d{2}-\d{2}|\d{1,2}[\/\-]\d{1,2}(?:[\/\-]\d{2,4})?)/;

/** Phase 3D (change 4): parse + validate a phone, return E.164 when valid. */
export function toE164(value: string): string | null {
  const parsed = parsePhoneNumberFromString(
    value,
    assistantConfig.booking.defaultRegion,
  );
  return parsed && parsed.isValid() ? parsed.number : null;
}

function matchPhone(text: string): string | undefined {
  const m = text.match(/(\+?\d[\d\s\-()]{7,}\d)/);
  if (!m) return undefined;
  const value = sanitizeUserText(m[1]!, 30).trim();
  if (NOT_A_PHONE.test(value)) return undefined;
  const digits = value.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) return undefined;
  if (!PHONE_RE.test(value)) return undefined;
  // Phase 3D: must be a real number for the default region -> store E.164
  return toE164(value) ?? undefined;
}

/** A phone-like value rejected by validation — with a concrete example. */
function invalidPhoneReason(value: string): string {
  const region = assistantConfig.booking.defaultRegion;
  const example = assistantConfig.booking.examplePhone;
  const ex = toE164(example);
  const exIntl = ex ? ` or ${ex}` : "";
  return `"${value}" isn't a valid phone number — please give a full ${region} number like ${example}${exIntl}.`;
}

/** Phone-like token that failed validation. */
export function findInvalidPhone(text: string): string | undefined {
  const m = text.match(/(\+?\d[\d\s\-()]{3,}\d)/);
  if (!m) return undefined;
  const value = sanitizeUserText(m[1]!, 30).trim();
  // dates (12/12, 2026-12-01) and lone years are not contact attempts
  if (NOT_A_PHONE.test(value)) return undefined;
  const digits = value.replace(/\D/g, "");
  if (digits.length < 5) return undefined;
  if (digits.length >= 8 && digits.length <= 15 && PHONE_RE.test(value)) {
    // shape is fine but the region parser rejects it -> invalid with example
    return toE164(value) ? undefined : value;
  }
  return value;
}

/** Phase 3D (change 5): setting/location words. */
function matchSetting(text: string): string | undefined {
  const m = text
    .toLowerCase()
    .match(/\b(clinic|hospital|telehealth|tele-health|video|phone)\b/);
  if (!m) return undefined;
  return m[1] === "tele-health" ? "telehealth" : m[1];
}

/** Phase 3D (change 5): IANA timezone ("Asia/Dhaka") or a small alias list. */
function matchTimezone(text: string): string | undefined {
  const lower = text.toLowerCase();
  const iana = lower.match(/\b([a-z]+\/[a-z_]+)\b/);
  if (iana) {
    return iana[1]!.split("/").map((p) => p[0]!.toUpperCase() + p.slice(1)).join("/");
  }
  const alias: Record<string, string> = {
    dhaka: "Asia/Dhaka",
    utc: "UTC",
    gmt: "UTC",
  };
  const hit = lower.match(/\b(dhaka|utc|gmt)\b/);
  return hit ? alias[hit[1]!] : undefined;
}

function matchName(text: string): string | undefined {
  const m = text.match(/\bmy name is\s+([a-z][a-z' -]{0,40})/i);
  if (!m) return undefined;
  return sanitizeUserText(m[1]!.trim(), 40);
}

/**
 * Extract every field present in one message. Never mutates — the dialog
 * manager decides what to do with slots and issues.
 */
export function extractSlots(
  text: string,
  now: Date,
  opts?: { expectsLanguage?: boolean; expectsContact?: boolean },
): Extraction {
  const slots: BookingFields = {};
  const issues: SlotIssue[] = [];
  const lower = text.toLowerCase();
  /* Direct extractor calls validate contact by default (tests and the lookup
   * flows rely on it); the manager narrows it to the turns where a contact
   * detail is actually being asked for. */
  const wantsContact = opts?.expectsContact !== false;

  const service = matchService(lower);
  if (service) slots.service = service;

  // Phase 3E: the language slot. `opts.expectsLanguage` is set while the
  // manager is waiting for this answer, which is what lets a bare "bengali"
  // count without a cue; every other message needs the cue (B false-positive
  // guard, e.g. "english breakfast").
  const lang = extractLanguageSlot(text, {
    expectsLanguage: opts?.expectsLanguage ?? false,
  });
  if (lang?.kind === "pair" && lang.pair) {
    slots.language = lang.pair.value;
    slots.languageSupported = lang.pair.status === "supported";
    slots.languageStatus = lang.pair.status;
    slots.languageEcho = lang.pair.echo;
    if (lang.pair.defaultUsed) slots.languageDefaulted = true;
    if (lang.pair.onRequest.length > 0) {
      slots.languageOnRequestNames = lang.pair.onRequest;
    }
  } else if (lang?.kind === "same") {
    issues.push({
      field: "language",
      value: lang.raw ?? "",
      reason: `${lang.raw} on both sides is one language — I need two different languages.`,
    });
  } else if (lang?.kind === "ambiguous") {
    issues.push({
      field: "language",
      value: lang.raw ?? "",
      reason: `I'm not sure which language "${lang.raw}" means.`,
    });
  } else if (lang?.kind === "unknown") {
    issues.push({
      field: "language",
      value: lang.raw ?? "",
      reason: `I don't know ${lang.raw} as an interpreting language.`,
    });
  }

  const date: ParsedDate | null = parseDate(text, now);
  if (date) {
    if (date.iso === "invalid") {
      issues.push({
        field: "date",
        value: sanitizeUserText(date.raw, 30),
        reason: `"${sanitizeUserText(date.raw, 30)}" isn't a real calendar date — try a day like 12 Dec or 2026-12-12.`,
      });
    } else {
      slots.date = date.iso;
      slots.dateRaw = date.raw;
    }
  }

  const time: ParsedTime | null = parseTime(text, now);
  if (time) {
    if (time.hm === "invalid") {
      issues.push({
        field: "time",
        value: sanitizeUserText(time.raw, 30),
        reason: `"${sanitizeUserText(time.raw, 30)}" isn't a valid time — try something like 3pm or 15:00.`,
      });
    } else {
      slots.time = time.hm;
      slots.timeRaw = time.raw;
    }
  }

  // Phase 3D (change 10): no dates more than a year out (checked with time
  // when present, otherwise the date alone against midnight)
  if (slots.date) {
    const probe = new Date(`${slots.date}T${slots.time ?? "00:00"}:00`);
    const horizon = new Date(now.getTime() + 366 * 24 * 3_600_000);
    if (!Number.isNaN(probe.getTime()) && probe.getTime() > horizon.getTime()) {
      issues.push({
        field: "date",
        value: slots.date,
        reason: `${slots.date} is more than a year away — bookings only open a year ahead.`,
      });
      delete slots.date;
      delete slots.dateRaw;
    }
  }
  /* R2.5: "yesterday at 3pm" used to parse as no date at all, so the assistant
   * silently re-asked the same question with no explanation. Say it plainly. */
  if (!slots.date) {
    const past = findPastDatePhrase(text);
    if (past) {
      issues.push({
        field: "date",
        value: past,
        reason: `"${past}" has already passed — I can only book a future date. What day works instead? (for example tomorrow or 2026-12-20)`,
      });
    }
  }

  // future checks: a past DATE is a date issue; a past TIME today is a time issue
  if (slots.date && !isFuture(slots.date, null, now)) {
    issues.push({
      field: "date",
      value: slots.dateRaw ?? slots.date,
      reason: `${slots.date} is in the past — what day works instead?`,
    });
    delete slots.date;
    delete slots.dateRaw;
  } else if (slots.date && slots.time && !isFuture(slots.date, slots.time, now)) {
    issues.push({
      field: "time",
      value: slots.timeRaw ?? slots.time,
      reason: `${slots.date} ${slots.time} has already passed — what time works instead?`,
    });
    delete slots.time;
    delete slots.timeRaw;
  }

  const duration = matchDuration(text);
  if (duration) {
    slots.durationMinutes = duration.minutes;
    slots.durationRaw = duration.raw;
  } else {
    const bare = matchBareDuration(text, { slots: Object.keys(slots).filter((k) => !k.endsWith("Raw")).length });
    if (bare) {
      slots.durationMinutes = bare.minutes;
      slots.durationRaw = bare.raw;
    }
  }

  const email = matchEmail(text);
  if (email) slots.email = email;
  else if (wantsContact) {
    const bad = findInvalidEmail(text);
    if (bad) {
      issues.push({
        field: "email",
        value: bad,
        reason: `"${bad}" doesn't look like an email. Try name@example.com.`,
      });
    } else {
      /* R6.2: "not-an-email" has no @ at all, so the old matcher said nothing
       * and the user got a silent re-ask. If the turn is an answer to the
       * contact question and the text looks like an attempt, name the problem. */
      const attempt = looksLikeEmailAttempt(text);
      if (attempt) {
        issues.push({
          field: "email",
          value: attempt,
          reason: `"${attempt}" doesn't look like an email. Try name@example.com.`,
        });
      }
    }
  }

  const phone = matchPhone(text);
  if (phone) slots.phone = phone;
  else if (wantsContact) {
    /* Phase 5: only complain about a bad number when a contact detail is
     * actually being asked for — "12345" as an answer to the setting question
     * is an unrecognised setting, not an invalid phone number. */
    const bad = findInvalidPhone(text);
    if (bad) {
      issues.push({
        field: "phone",
        value: bad,
        reason: invalidPhoneReason(bad),
      });
    }
  }

  const name = matchName(text);
  if (name) slots.name = name;

  // Phase 3D (change 5): setting + timezone
  const setting = matchSetting(text);
  if (setting) slots.setting = setting;
  const tz = matchTimezone(text);
  if (tz) slots.timezone = tz;

  /* Phase 3E (B/C): while the manager is waiting for the language, a bare
   * word we cannot place is an unknown LANGUAGE, not a mystery message — it
   * goes down the slot-recovery path (re-ask, buttons, then a human) instead
   * of counting as "I don't understand you". */
  if (
    opts?.expectsLanguage &&
    !slots.language &&
    issues.length === 0 &&
    Object.keys(slots).length === 0
  ) {
    const candidate = bareLanguageCandidate(text);
    if (candidate) {
      issues.push({
        field: "language",
        value: candidate,
        reason: `I don't know ${candidate} as an interpreting language.`,
      });
    }
  }

  return { slots, issues };
}

/**
 * Phase 3D (change 4): masked contact for every user-visible summary.
 * The full value stays in storage only.
 */
export function maskContact(value: string): string {
  if (value.includes("@")) {
    const at = value.indexOf("@");
    const user = value.slice(0, at);
    const domain = value.slice(at + 1);
    return `${user.slice(0, 1)}•••@${domain}`;
  }
  const parsed = parsePhoneNumberFromString(
    value,
    assistantConfig.booking.defaultRegion,
  );
  if (parsed && parsed.isValid()) {
    const national = parsed.nationalNumber;
    const head = national.slice(0, 2);
    const tail = national.slice(-4);
    return `+${parsed.countryCallingCode} ${head}•• ••• ${tail}`;
  }
  const digits = value.replace(/\D/g, "");
  if (digits.length >= 9) return `${value.slice(0, 5)}•••${value.slice(-4)}`;
  return "•••";
}

/** The contact slot is satisfied by either an email or a phone number. */
export function hasContact(fields: BookingFields): boolean {
  return Boolean(fields.email || fields.phone);
}

export function contactOf(fields: BookingFields): string | undefined {
  return fields.email ?? fields.phone;
}

/**
 * R2.6 (4B) — "no I meant phone", "actually make it video", "sorry, i said Bengali".
 *
 * Returns the corrected fragment so the caller can re-extract slots from it,
 * or null. The prefix forms are deliberately narrow: an unrelated "no" (for
 * example a refusal to share a phone number) must never be read as a slot
 * correction.
 */
export function stripCorrection(text: string): string | null {
  const m = String(text ?? "")
    .trim()
    .match(
      /^(?:no[,\s]+|sorry[,\s]+|actually[,\s]+)?(?:i\s+(?:meant|mean|said|was\s+saying)|make\s+it|change\s+it\s+to|i\s+wanted)\s+(.{2,60})$/i,
    );
  if (!m) return null;
  const fragment = m[1]!.replace(/[.!]+$/, "").trim();
  if (!fragment) return null;
  return fragment;
}
