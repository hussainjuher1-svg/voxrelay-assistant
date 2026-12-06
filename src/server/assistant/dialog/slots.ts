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
 * Supported languages — sourced from knowledge/languages.md (SAMPLE list).
 * [TODO: confirm with owner] if the real list differs.
 */
export const SUPPORTED_LANGUAGES: Array<{ name: string; aliases: string[] }> = [
  { name: "English", aliases: ["english"] },
  { name: "Bengali", aliases: ["bengali", "bangla"] },
  { name: "Arabic", aliases: ["arabic"] },
];

export const SUPPORTED_LANGUAGE_NAMES = SUPPORTED_LANGUAGES.map((l) => l.name);

/** Phase 3D (change 4): proper email shape (local@domain.tld). */
const EMAIL_RE =
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;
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

/** Resolve one word to a supported language (exact alias, then fuzzy typo). */
function resolveLangWord(word: string): string | null {
  const w = word.toLowerCase();
  for (const lang of SUPPORTED_LANGUAGES) {
    for (const alias of lang.aliases) {
      if (w === alias) return lang.name;
    }
  }
  for (const lang of SUPPORTED_LANGUAGES) {
    for (const alias of lang.aliases) {
      if (alias.length < 4) continue;
      if (
        fuzzyMatch(w, alias, assistantConfig.rules.fuzzy) ||
        fuzzyMatch(alias, w, assistantConfig.rules.fuzzy)
      ) {
        return lang.name;
      }
    }
  }
  return null;
}

/** Words that look pair-shaped but are not languages ("video to clinic"). */
const NOT_A_LANGUAGE_PAIR = new Set([
  "a", "an", "the", "my", "our", "your", "this", "that", "one", "today",
  "tomorrow", "morning", "afternoon", "evening", "video", "phone", "clinic",
  "hospital", "telehealth", "onsite", "site", "hour", "hours", "minute",
  "minutes", "day", "days", "week", "weeks", "yes", "no", "skip", "please",
]);

/**
 * Phase 3D (change 2): language PAIR extraction.
 * Accepts "English to Bengali", "Bengali-English", "English and Bengali",
 * or a single language — the other side comes from
 * config.booking.defaultLanguage ([TODO: confirm default language]).
 * Both sides validate against languages.md (SUPPORTED_LANGUAGES).
 */
export function matchLanguagePair(text: string): { value: string; supported: boolean } | undefined {
  const normalized = normalize(text);
  const tokens = normalized.split(/[^a-z]+/).filter(Boolean);

  // 1) every supported-language mention in order of appearance
  const distinct: string[] = [];
  for (const t of tokens) {
    const name = resolveLangWord(t);
    if (name && !distinct.includes(name)) distinct.push(name);
  }

  if (distinct.length >= 2) {
    return { value: `${distinct[0]} to ${distinct[1]}`, supported: true };
  }

  // 2) pair shape with one supported side: "Klingon to English" / "English to Klingon"
  if (distinct.length === 1) {
    const given = distinct[0]!;
    const pairShape = normalized.match(
      /\b([a-z]+)\s+(?:to|and|-|\/|then)\s+([a-z]+)\b/,
    );
    if (pairShape) {
      const resolved = [pairShape[1]!, pairShape[2]!].map((s) => ({
        s,
        name: resolveLangWord(s),
      }));
      // unsupported partner: a language-ish word that does not resolve
      const foreign = resolved.find(
        (x) => x.name === null && !NOT_A_LANGUAGE_PAIR.has(x.s) && x.s.length >= 3,
      );
      if (foreign) return { value: cap(foreign.s), supported: false };
      const otherName = resolved.find((x) => x.name && x.name !== given)?.name;
      if (otherName) {
        const first = resolved[0]!.name ?? given;
        const second = resolved[1]!.name ?? otherName;
        return { value: `${first} to ${second}`, supported: true };
      }
    }
    // 3) single language -> pair with the default
    const def = assistantConfig.booking.defaultLanguage;
    const otherSide =
      given === def
        ? SUPPORTED_LANGUAGE_NAMES.find((n) => n !== given) ?? def
        : def;
    return { value: `${given} to ${otherSide}`, supported: true };
  }

  // 4) no supported language: legacy unsupported detection
  return matchUnsupportedLanguage(normalized);
}

function cap(s: string): string {
  return s[0]!.toUpperCase() + s.slice(1);
}

/** Candidate word before "interpreter" or after "in" — unsupported language. */
function matchUnsupportedLanguage(normalized: string): { value: string; supported: boolean } | undefined {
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
    return { value: cap(cand[1]), supported: false };
  }
  const inLang = normalized.match(/\b(?:in|language:)\s+([a-z]+)\b/);
  if (inLang && inLang[1] && inLang[1].length >= 3) {
    return { value: cap(inLang[1]), supported: false };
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
export function extractSlots(text: string, now: Date): Extraction {
  const slots: BookingFields = {};
  const issues: SlotIssue[] = [];
  const lower = text.toLowerCase();

  const service = matchService(lower);
  if (service) slots.service = service;

  const lang = matchLanguagePair(text);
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
