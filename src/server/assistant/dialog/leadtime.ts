/**
 * Phase 3D (change 3): lead-time rule — the number of hours is READ from
 * knowledge/how-to-book.md ("at least 24 hours in advance"), never
 * hardcoded. If the doc can't provide it, the gate stays off.
 */
import { getKnowledge } from "../knowledge/loader";

export function leadTimeHours(): number | null {
  const { entries } = getKnowledge();
  const entry =
    entries.find((e) => e.fileId === "how-to-book") ??
    entries.find((e) => /^how to book$/i.test(e.title));
  if (!entry) return null;
  const m = entry.answer.match(/at least (\d+)\s*hours?\s+in advance/i);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** First slot at least `hours` after `now`, rounded up to the next hour. */
export function firstSlotAfter(
  now: Date,
  hours: number,
): { iso: string; hm: string } {
  const d = new Date(now.getTime() + hours * 3_600_000);
  if (d.getMinutes() > 0 || d.getSeconds() > 0 || d.getMilliseconds() > 0) {
    d.setHours(d.getHours() + 1);
    d.setMinutes(0, 0, 0);
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return {
    iso: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
    hm: `${pad(d.getHours())}:00`,
  };
}

/** Is `date`+`time` inside the lead time relative to `now`? */
export function insideLeadTime(
  date: string,
  time: string,
  now: Date,
  hours: number,
): boolean {
  const start = new Date(`${date}T${time}:00`);
  if (Number.isNaN(start.getTime())) return false;
  return start.getTime() - now.getTime() < hours * 3_600_000;
}
