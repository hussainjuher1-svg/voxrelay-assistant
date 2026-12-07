/**
 * Date/time parsing for slot extraction (Phase 3, task 3).
 * Deterministic, no dependencies, injectable `now` for tests.
 *
 * Supported dates: today, tomorrow, weekdays ("monday", "next monday"),
 * "12 Dec" / "Dec 12", "12/12" (dd/mm), ISO "2026-12-12".
 * Supported times: "3pm", "3 pm", "15:00", "3 o'clock", "at 3".
 * Bare 12-hour hours without a meridiem are read as afternoon (1-11 -> PM).
 */

export type ParsedDate = {
  /** yyyy-mm-dd */
  iso: string;
  /** the matched text */
  raw: string;
  position: number;
};

export type ParsedTime = {
  /** HH:MM (24h) */
  hm: string;
  raw: string;
  position: number;
};

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3,
  apr: 4, april: 4, may: 5, jun: 6, june: 6, jul: 7, july: 7,
  aug: 8, august: 8, sep: 9, sept: 9, september: 9, oct: 10,
  october: 10, nov: 11, november: 11, dec: 12, december: 12,
};

const WEEKDAYS: Record<string, number> = {
  sun: 0, sunday: 0, mon: 1, monday: 1, tue: 2, tues: 2, tuesday: 2,
  wed: 3, weds: 3, wednesday: 3, thu: 4, thur: 4, thurs: 4,
  thursday: 4, fri: 5, friday: 5, sat: 6, saturday: 6,
};

const MONTH_NAMES = Object.keys(MONTHS);
const WEEKDAY_NAMES = Object.keys(WEEKDAYS);

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

export function toIsoDate(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** Real calendar date (rejects 2026-02-30 etc.). */
export function isValidCalendarDate(y: number, m: number, day: number): boolean {
  if (m < 1 || m > 12 || day < 1 || day > 31) return false;
  const d = new Date(y, m - 1, day);
  return d.getFullYear() === y && d.getMonth() === m - 1 && d.getDate() === day;
}

type DateCandidate = { pos: number; iso: string; raw: string };

/**
 * Find the earliest date mention in `text`. Returns null when no date
 * pattern is present. Does NOT validate past/future — callers do.
 */
export function parseDate(text: string, now: Date): ParsedDate | null {
  const lower = text.toLowerCase();
  const candidates: DateCandidate[] = [];
  const today = startOfDay(now);

  const push = (pos: number, d: Date, raw: string) => {
    if (pos < 0) return;
    candidates.push({ pos, iso: toIsoDate(d), raw });
  };

  // ISO: 2026-12-12
  for (const m of lower.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const day = Number(m[3]);
    if (isValidCalendarDate(y, mo, day)) {
      push(m.index ?? 0, new Date(y, mo - 1, day), m[0]);
    } else {
      // invalid ISO — surface it so the caller can reject explicitly
      candidates.push({ pos: m.index ?? 0, iso: "invalid", raw: m[0] });
    }
  }

  // dd/mm or dd/mm/yyyy (2-digit year -> 20xx)
  for (const m of lower.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)) {
    const day = Number(m[1]);
    const mo = Number(m[2]);
    let y = now.getFullYear();
    if (m[3]) {
      const yy = Number(m[3]);
      y = yy < 100 ? 2000 + yy : yy;
    }
    if (isValidCalendarDate(y, mo, day)) {
      push(m.index ?? 0, new Date(y, mo - 1, day), m[0]);
    } else {
      candidates.push({ pos: m.index ?? 0, iso: "invalid", raw: m[0] });
    }
  }

  // today / tomorrow
  const tIdx = lower.indexOf("today");
  if (tIdx >= 0) push(tIdx, today, "today");
  const tomIdx = lower.indexOf("tomorrow");
  if (tomIdx >= 0) {
    const d = new Date(today);
    d.setDate(d.getDate() + 1);
    push(tomIdx, d, "tomorrow");
  }
  // Phase 3D (change 10): casual abbreviations
  const tm = lower.match(/\b(tmrw|tmr|tomr)\b/);
  if (tm) {
    const d = new Date(today);
    d.setDate(d.getDate() + 1);
    push(tm.index ?? 0, d, tm[0]);
  }

  /* R6.1: romanized Bengali date words, because this is Chattogram.
   *   kal / kaal        tomorrow        agam kal / agamkal  day after tomorrow
   *   "20 tarik"        the 20th        "20 tarikh"         the 20th
   * A romanized speaker types these far more often than "tomorrow". */
  const kalIdx = lower.search(/\b(?:agam\s*kal|agamkal)\b/);
  if (kalIdx >= 0) {
    const d = new Date(today);
    d.setDate(d.getDate() + 2);
    push(kalIdx, d, "agam kal");
  } else {
    const kal = lower.match(/\b(?:kal|kaal)\b/);
    if (kal) {
      const d = new Date(today);
      d.setDate(d.getDate() + 1);
      push(kal.index ?? 0, d, kal[0]);
    }
  }

  /* "20 tarik" / "20 tarikh" — a day number with the Bengali word for date. */
  for (const m of lower.matchAll(/\b(\d{1,2})\s*(?:tarik|tarikh|tariq)\b/g)) {
    const day = Number(m[1]);
    if (day >= 1 && day <= 31) {
      const d = nextOccurrenceOfDay(today, day);
      if (d) push(m.index ?? 0, d, m[0]);
    }
  }

  /* "the 20th" / "on 20th" with no month named: the next 20th. A day number is
   * unambiguous enough for a booking and the summary shows the full date, so
   * the user can correct it there. */
  for (const m of lower.matchAll(/\b(?:on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b/g)) {
    const day = Number(m[1]);
    if (day >= 1 && day <= 31) {
      const d = nextOccurrenceOfDay(today, day);
      if (d) push(m.index ?? 0, d, m[0].trim());
    }
  }

  // next <weekday> / bare <weekday> -> next strictly-future occurrence
  const wdRe = new RegExp(`\\b(next\\s+)?(${WEEKDAY_NAMES.join("|")})\\b`, "g");
  for (const m of lower.matchAll(wdRe)) {
    const target = WEEKDAYS[m[2]!]!;
    const d = new Date(today);
    let delta = (target - d.getDay() + 7) % 7;
    if (delta === 0) delta = 7; // strictly future (a bare weekday never means today)
    d.setDate(d.getDate() + delta);
    push(m.index ?? 0, d, m[0].trim());
  }

  // "12 Dec" / "Dec 12" (with optional year)
  const dayMonthRe = new RegExp(
    /* R6: a 4-digit year must look like one. "20 dec 1400" is not the year
     * 1400 — it is a mis-read clock time, and the date must stay unspecified
     * so the flow asks for it. */
    `\\b(\\d{1,2})\\s+(${MONTH_NAMES.join("|")})(?:\\s+((?:19|20)\\d{2}))?\\b`,
    "g",
  );
  for (const m of lower.matchAll(dayMonthRe)) {
    const day = Number(m[1]);
    const mo = MONTHS[m[2]!]!;
    let y = m[3] ? Number(m[3]) : now.getFullYear();
    if (!m[3]) {
      // no year: this year's date, next year if already past
      if (!isValidCalendarDate(y, mo, day)) {
        candidates.push({ pos: m.index ?? 0, iso: "invalid", raw: m[0] });
        continue;
      }
      const thisYear = new Date(y, mo - 1, day);
      if (thisYear < today) y += 1;
    }
    if (isValidCalendarDate(y, mo, day)) {
      push(m.index ?? 0, new Date(y, mo - 1, day), m[0]);
    } else {
      candidates.push({ pos: m.index ?? 0, iso: "invalid", raw: m[0] });
    }
  }
  const monthDayRe = new RegExp(
    `\\b(${MONTH_NAMES.join("|")})\\s+(\\d{1,2})(?:,?\\s+((?:19|20)\\d{2}))?\\b`,
    "g",
  );
  for (const m of lower.matchAll(monthDayRe)) {
    const mo = MONTHS[m[1]!]!;
    const day = Number(m[2]);
    let y = m[3] ? Number(m[3]) : now.getFullYear();
    if (!m[3]) {
      if (!isValidCalendarDate(y, mo, day)) {
        candidates.push({ pos: m.index ?? 0, iso: "invalid", raw: m[0] });
        continue;
      }
      const thisYear = new Date(y, mo - 1, day);
      if (thisYear < today) y += 1;
    }
    if (isValidCalendarDate(y, mo, day)) {
      push(m.index ?? 0, new Date(y, mo - 1, day), m[0]);
    } else {
      candidates.push({ pos: m.index ?? 0, iso: "invalid", raw: m[0] });
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.pos - b.pos);
  const best = candidates[0]!;
  return { iso: best.iso, raw: best.raw, position: best.pos };
}

/**
 * The next time a day-of-month comes around, today included only when it is
 * still in the future. Used for "the 20th" and "20 tarik", where no month is
 * named: try this month, then next month, then the one after.
 */
function nextOccurrenceOfDay(today: Date, day: number): Date | null {
  for (let ahead = 0; ahead <= 2; ahead += 1) {
    const probe = new Date(today.getFullYear(), today.getMonth() + ahead, day);
    // a month without that day rolls over (31 Feb -> 3 Mar): reject it
    if (probe.getDate() !== day) continue;
    if (probe >= today) return probe;
  }
  return null;
}

type TimeCandidate = { pos: number; hm: string; raw: string };

function hm(h: number, min: number): string | null {
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return `${pad(h)}:${pad(min)}`;
}

/** Earliest time mention; bare 12-hour hours default to PM (1-11 -> 13-23). */
export function parseTime(text: string, now?: Date): ParsedTime | null {
  const lower = text.toLowerCase();
  const candidates: TimeCandidate[] = [];
  const push = (pos: number, value: string | null, raw: string) => {
    if (pos < 0) return;
    candidates.push({ pos, hm: value ?? "invalid", raw });
  };

  // 15:00 / 3:00pm / 3:00 pm / 3:30
  // zero-padded hours read as 24h ("09:45"); bare 1-11 -> PM (like o'clock)
  for (const m of lower.matchAll(/\b(\d{1,2}):(\d{2})\s*(am|pm)?\b/g)) {
    let h = Number(m[1]);
    const min = Number(m[2]);
    const mer = m[3];
    const zeroPadded = m[1]!.length === 2 && m[1]![0] === "0";
    if (mer === "pm" && h < 12) h += 12;
    else if (mer === "am" && h === 12) h = 0;
    else if (!mer && !zeroPadded && h >= 1 && h <= 11) h += 12;
    push(m.index ?? 0, hm(h, min), m[0].trim());
  }
  // 3pm / 3 pm
  for (const m of lower.matchAll(/\b(\d{1,2})\s*(am|pm)\b/g)) {
    let h = Number(m[1]);
    const mer = m[2];
    if (mer === "pm" && h < 12) h += 12;
    if (mer === "am" && h === 12) h = 0;
    push(m.index ?? 0, hm(h, 0), m[0].trim());
  }
  // 3 o'clock / 3 o clock
  for (const m of lower.matchAll(/\b(\d{1,2})\s*o'?\s*clock\b/g)) {
    let h = Number(m[1]);
    if (h >= 1 && h <= 11) h += 12; // bare hour -> afternoon
    push(m.index ?? 0, hm(h, 0), m[0].trim());
  }
  // R6.1: 1400 / at 1400 / 1400 hrs — military time, unambiguous when the
  // digits are a valid clock reading and the token is not part of a longer
  // number (a bare "2026" is a year, not 20:26).
  for (const m of lower.matchAll(/\b(?:at\s+)?([01]\d|2[0-3])([0-5]\d)\s*(?:hrs|hours)?\b/g)) {
    const before = lower.slice(Math.max(0, (m.index ?? 0) - 1), m.index ?? 0);
    const after = lower.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 1);
    const glued = before === ":" || /[\d/.-]/.test(after) || /[\d/.-]/.test(before);
    const explicit = /^\s*(?:hrs|hours)\s*$/.test(m[0].slice(m[0].indexOf(m[1]!) + 4)) || /\bat\s+/.test(m[0]);
    if (glued || !explicit) continue;
    push(m.index ?? 0, hm(Number(m[1]), Number(m[2])), m[0].trim());
  }
  // "at 3" / "at 15"
  for (const m of lower.matchAll(/\bat\s+(\d{1,2})\b(?!\s*:)/g)) {
    let h = Number(m[1]);
    if (h >= 1 && h <= 11) h += 12;
    push(m.index ?? 0, hm(h, 0), m[0].trim());
  }
  // Phase 3D (change 10): midnight / noon
  const midIdx = lower.indexOf("midnight");
  if (midIdx >= 0) push(midIdx, hm(0, 0), "midnight");
  const noonIdx = lower.indexOf("noon");
  if (noonIdx >= 0 && !/afternoon/.test(lower.slice(Math.max(0, noonIdx - 6), noonIdx + 4))) {
    push(noonIdx, hm(12, 0), "noon");
  }
  // Phase 3D (change 10): "in 2 hours" (relative to now)
  if (now) {
    for (const m of lower.matchAll(/\bin\s+(\d{1,2})\s*hours?\b/g)) {
      const d = new Date(now.getTime() + Number(m[1]) * 3_600_000);
      push(m.index ?? 0, hm(d.getHours(), d.getMinutes()), m[0].trim());
    }
  }

  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.pos - b.pos);
  const best = candidates[0]!;
  return { hm: best.hm, raw: best.raw, position: best.pos };
}

/** Is date+time strictly in the future? */
export function isFuture(iso: string, hmValue: string | null, now: Date): boolean {
  if (iso === "invalid") return false;
  const [y, m, d] = iso.split("-").map(Number);
  const today = startOfDay(now);
  const day = new Date(y!, m! - 1, d!);
  if (day.getTime() !== today.getTime()) return day.getTime() > today.getTime();
  if (!hmValue || hmValue === "invalid") return true; // date-only: today is fine, time checked later
  const [hh, mm] = hmValue.split(":").map(Number);
  const target = new Date(y!, m! - 1, d!, hh!, mm!);
  return target.getTime() > now.getTime();
}

/** "2026-12-12" + "15:00" -> "Sun, Dec 12, 2026 at 15:00" (deterministic). */
export function formatSlot(iso: string, hmValue: string | null): string {
  if (iso === "invalid") return "an invalid date";
  const [y, m, d] = iso.split("-").map(Number);
  const date = new Date(y!, m! - 1, d!);
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const base = `${days[date.getDay()]}, ${months[m! - 1]} ${d}, ${y}`;
  return hmValue && hmValue !== "invalid" ? `${base} at ${hmValue}` : base;
}

/** Add minutes to an HH:MM string (for availability alternatives). */
export function addMinutes(hmValue: string, minutes: number): string | null {
  const [h, m] = hmValue.split(":").map(Number);
  if (h === undefined || m === undefined) return null;
  const total = h * 60 + m + minutes;
  if (total < 0 || total > 23 * 60 + 59) return null;
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
}
