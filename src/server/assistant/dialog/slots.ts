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

export type ServiceType = "on-site" | "phone" | "video";

export type BookingFields = {
  service?: ServiceType;
  /** canonical supported name, or the raw candidate when unsupported */
  language?: string;
  languageSupported?: boolean;
  date?: string; // yyyy-mm-dd
  dateRaw?: string;
  time?: string; // HH:MM
  timeRaw?: string;
  durationMinutes?: number;
  durationRaw?: string;
  email?: string;
  phone?: string;
  name?: string;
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
 * Supported languages — sourced from knowledge/languages.md (SAMPLE list).
 * [TODO: confirm with owner] if the real list differs.
 */
export const SUPPORTED_LANGUAGES: Array<{ name: string; aliases: string[] }> = [
  { name: "English", aliases: ["english"] },
  { name: "Bengali", aliases: ["bengali", "bangla"] },
  { name: "Arabic", aliases: ["arabic"] },
];

export const SUPPORTED_LANGUAGE_NAMES = SUPPORTED_LANGUAGES.map((l) => l.name);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PHONE_RE = /^\+?[\d][\d\s\-()]{7,}\d$/;

/** Strip control characters and cap length — user text is data, never code. */
export function sanitizeUserText(text: string, max = 200): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").slice(0, max);
}

function matchService(text: string): ServiceType | undefined {
  const patterns: Array<[RegExp, ServiceType]> = [
    [/\b(phone|call|telephony|telephonic)\b/, "phone"],
    [/\b(video|telehealth|tele-health|virtual|zoom)\b/, "video"],
    [/\b(on-?site|onsite|in person|in-person|face to face|face-to-face)\b/, "on-site"],
  ];
  let best: { pos: number; service: ServiceType } | null = null;
  for (const [re, service] of patterns) {
    const m = text.match(re);
    if (m && (best === null || (m.index ?? 1e9) < best.pos)) {
      best = { pos: m.index ?? 0, service };
    }
  }
  return best?.service;
}

function matchLanguage(text: string): { value: string; supported: boolean } | undefined {
  const normalized = normalize(text);
  // 1) exact alias anywhere
  for (const lang of SUPPORTED_LANGUAGES) {
    for (const alias of lang.aliases) {
      if (new RegExp(`\\b${alias}\\b`).test(normalized)) {
        return { value: lang.name, supported: true };
      }
    }
  }
  // 2) fuzzy alias (typos: "bengli", "arabc") — fuzzyMatch requires the
  // shorter string as pattern, so try both directions
  for (const lang of SUPPORTED_LANGUAGES) {
    for (const alias of lang.aliases) {
      if (alias.length < 4) continue;
      const hit = normalized.split(" ").some(
        (t) =>
          fuzzyMatch(t, alias, assistantConfig.rules.fuzzy) ||
          fuzzyMatch(alias, t, assistantConfig.rules.fuzzy),
      );
      if (hit) return { value: lang.name, supported: true };
    }
  }
  // 3) candidate word right before "interpreter(s)/interpreting"
  //    (skip articles and common non-language words: "an interpreter")
  const NOT_A_LANGUAGE = new Set([
    "a", "an", "the", "my", "our", "your", "his", "her", "their", "this",
    "that", "one", "need", "needs", "want", "get", "find", "hire", "request",
    "book", "looking", "professional", "certified", "qualified", "good",
    "best", "same", "no",
  ]);
  const cand = normalized.match(
    /\b([a-z]+)\s+(?:(?:on-?site|phone|video)\s+)?interpreters?\b/,
  );
  if (cand && cand[1] && !NOT_A_LANGUAGE.has(cand[1])) {
    return { value: cand[1][0]!.toUpperCase() + cand[1].slice(1), supported: false };
  }
  // 4) "in <language>" / "language: <x>"
  const inLang = normalized.match(/\b(?:in|language:)\s+([a-z]+)\b/);
  if (inLang && inLang[1] && inLang[1].length >= 3) {
    return {
      value: inLang[1][0]!.toUpperCase() + inLang[1].slice(1),
      supported: false,
    };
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
  if (!m) return undefined;
  const value = sanitizeUserText(m[1]!, 120);
  return EMAIL_RE.test(value) ? undefined : value;
}

/** Dates are not phone numbers — skip these shapes. */
const NOT_A_PHONE =
  /^(?:\d{4}-\d{2}-\d{2}|\d{1,2}[\/\-]\d{1,2}(?:[\/\-]\d{2,4})?)/;

function matchPhone(text: string): string | undefined {
  const m = text.match(/(\+?\d[\d\s\-()]{7,}\d)/);
  if (!m) return undefined;
  const value = sanitizeUserText(m[1]!, 30).trim();
  if (NOT_A_PHONE.test(value)) return undefined;
  const digits = value.replace(/\D/g, "");
  if (digits.length < 8 || digits.length > 15) return undefined;
  return PHONE_RE.test(value) ? value : undefined;
}

/** Phone-like token that failed validation. */
export function findInvalidPhone(text: string): string | undefined {
  const m = text.match(/(\+?\d[\d\s\-()]{3,}\d)/);
  if (!m) return undefined;
  const value = sanitizeUserText(m[1]!, 30).trim();
  // dates (12/12, 2026-12-01) and lone years are not contact attempts
  if (NOT_A_PHONE.test(value)) return undefined;
  const digits = value.replace(/\D/g, "");
  if (digits.length >= 8 && digits.length <= 15 && PHONE_RE.test(value)) {
    return undefined;
  }
  if (digits.length < 5) return undefined;
  return value;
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
export function extractSlots(text: string, now: Date): Extraction {
  const slots: BookingFields = {};
  const issues: SlotIssue[] = [];
  const lower = text.toLowerCase();

  const service = matchService(lower);
  if (service) slots.service = service;

  const lang = matchLanguage(text);
  if (lang) {
    slots.language = lang.value;
    slots.languageSupported = lang.supported;
    if (!lang.supported) {
      issues.push({
        field: "language",
        value: lang.value,
        reason: `${lang.value} isn't in the supported list — we have ${SUPPORTED_LANGUAGE_NAMES.join(", ")}.`,
      });
    }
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

  const time: ParsedTime | null = parseTime(text);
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
  }

  const email = matchEmail(text);
  if (email) slots.email = email;
  else {
    const bad = findInvalidEmail(text);
    if (bad) {
      issues.push({
        field: "email",
        value: bad,
        reason: `"${bad}" doesn't look like a valid email — please give me an address like name@example.com.`,
      });
    }
  }

  const phone = matchPhone(text);
  if (phone) slots.phone = phone;
  else {
    const bad = findInvalidPhone(text);
    if (bad) {
      issues.push({
        field: "phone",
        value: bad,
        reason: `"${bad}" doesn't look like a valid phone number — please give me a number with at least 8 digits.`,
      });
    }
  }

  const name = matchName(text);
  if (name) slots.name = name;

  return { slots, issues };
}

/** The contact slot is satisfied by either an email or a phone number. */
export function hasContact(fields: BookingFields): boolean {
  return Boolean(fields.email || fields.phone);
}

export function contactOf(fields: BookingFields): string | undefined {
  return fields.email ?? fields.phone;
}
