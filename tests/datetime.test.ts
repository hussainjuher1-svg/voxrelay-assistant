/**
 * Phase 3 unit tests — date/time parsing (task 3).
 * Fixed `now`: Sunday 2026-12-06 10:00 local.
 */
import { describe, expect, it } from "vitest";
import {
  parseDate,
  parseTime,
  isFuture,
  formatSlot,
  addMinutes,
  isValidCalendarDate,
} from "../src/server/assistant/dialog/datetime";

const NOW = new Date(2026, 11, 6, 10, 0, 0); // Dec 6 2026 is a Sunday

describe("parseDate", () => {
  it("today / tomorrow", () => {
    expect(parseDate("let's meet today", NOW)?.iso).toBe("2026-12-06");
    expect(parseDate("tomorrow at 3pm", NOW)?.iso).toBe("2026-12-07");
    expect(parseDate("TOMORROW", NOW)?.raw.toLowerCase()).toBe("tomorrow");
  });

  it("bare weekday -> next strictly-future occurrence", () => {
    // Sunday +1 = Monday
    expect(parseDate("book for monday", NOW)?.iso).toBe("2026-12-07");
    // Sunday itself must not mean today
    expect(parseDate("book for sunday", NOW)?.iso).toBe("2026-12-13");
    expect(parseDate("on friday", NOW)?.iso).toBe("2026-12-11");
  });

  it("next monday is strictly future even when said on that weekday", () => {
    const monday = new Date(2026, 11, 7, 9, 0, 0);
    expect(parseDate("next monday", monday)?.iso).toBe("2026-12-14");
    expect(parseDate("monday", monday)?.iso).toBe("2026-12-14");
  });

  it('"12 Dec" and "Dec 12" (current year, next year when past)', () => {
    expect(parseDate("on 12 Dec", NOW)?.iso).toBe("2026-12-12");
    expect(parseDate("Dec 12", NOW)?.iso).toBe("2026-12-12");
    expect(parseDate("3 Dec", NOW)?.iso).toBe("2027-12-03"); // past -> next year
    expect(parseDate("12 December 2027", NOW)?.iso).toBe("2027-12-12");
  });

  it("dd/mm and ISO", () => {
    expect(parseDate("on 25/12", NOW)?.iso).toBe("2026-12-25");
    expect(parseDate("25/12/2027", NOW)?.iso).toBe("2027-12-25");
    expect(parseDate("set it for 2027-01-15", NOW)?.iso).toBe("2027-01-15");
    // slash dates are read dd/mm only — 12/31 is not a valid day/month pair
    expect(parseDate("12/31/2026", NOW)?.iso).toBe("invalid");
  });

  it("rejects impossible calendar dates", () => {
    expect(parseDate("2026-02-30", NOW)?.iso).toBe("invalid");
    expect(parseDate("31/02/2026", NOW)?.iso).toBe("invalid");
    expect(isValidCalendarDate(2026, 2, 30)).toBe(false);
    expect(isValidCalendarDate(2026, 2, 28)).toBe(true);
  });

  it("earliest mention wins when several dates appear", () => {
    const r = parseDate("not tomorrow but 12 Dec", NOW);
    expect(r?.iso).toBe("2026-12-07"); // tomorrow is earlier in the text
  });

  it("returns null when no date is present", () => {
    expect(parseDate("hello there", NOW)).toBeNull();
  });
});

describe("parseTime", () => {
  it("meridiem forms", () => {
    expect(parseTime("at 3pm")?.hm).toBe("15:00");
    expect(parseTime("at 3 pm")?.hm).toBe("15:00");
    expect(parseTime("9am")?.hm).toBe("09:00");
    expect(parseTime("12am")?.hm).toBe("00:00");
    expect(parseTime("12pm")?.hm).toBe("12:00");
    expect(parseTime("11:30PM")?.hm).toBe("23:30");
  });

  it("24h clock", () => {
    expect(parseTime("start at 15:00")?.hm).toBe("15:00");
    expect(parseTime("09:45")?.hm).toBe("09:45");
  });

  it("o'clock and bare hour default to afternoon", () => {
    expect(parseTime("3 o'clock")?.hm).toBe("15:00");
    expect(parseTime("at 3")?.hm).toBe("15:00");
    expect(parseTime("at 12")?.hm).toBe("12:00");
  });

  it('bare "3:30" reads as afternoon (same rule as bare hours)', () => {
    expect(parseTime("3:30")?.hm).toBe("15:30");
  });

  it("earliest time in the text wins", () => {
    expect(parseTime("from 10am to 3pm")?.hm).toBe("10:00");
  });

  it("returns null without a time", () => {
    expect(parseTime("sometime soon")).toBeNull();
  });

  it("flags invalid clock values", () => {
    expect(parseTime("25:99")?.hm).toBe("invalid");
  });
});

describe("Phase 3D edge parsing (change 10)", () => {
  it("midnight and noon", () => {
    expect(parseTime("meet at midnight")?.hm).toBe("00:00");
    expect(parseTime("noon works")?.hm).toBe("12:00");
    expect(parseTime("12am")?.hm).toBe("00:00");
    expect(parseTime("12pm")?.hm).toBe("12:00");
  });

  it("tmrw abbreviations", () => {
    expect(parseDate("tmrw", NOW)?.iso).toBe("2026-12-07");
    expect(parseDate("tmr", NOW)?.iso).toBe("2026-12-07");
    expect(parseDate("tomr 3", NOW)?.iso).toBe("2026-12-07");
    // bare "3" is not a clock time on its own -> the flow re-asks the time;
    // with meridiem it parses fully
    expect(parseTime("tmrw 3", NOW)).toBeNull();
    expect(parseTime("tmrw 3pm", NOW)?.hm).toBe("15:00");
  });

  it("next monday 10am", () => {
    // from Sunday, "next monday" is the strictly-future occurrence (Dec 7)
    expect(parseDate("next monday 10am", NOW)?.iso).toBe("2026-12-07");
    expect(parseTime("next monday 10am", NOW)?.hm).toBe("10:00");
    // on that weekday itself it jumps a week
    const monday = new Date(2026, 11, 7, 9, 0, 0);
    expect(parseDate("next monday 10am", monday)?.iso).toBe("2026-12-14");
  });

  it("in 2 hours (relative to now)", () => {
    expect(parseTime("in 2 hours", NOW)?.hm).toBe("12:00");
    expect(parseTime("in 30 minutes", NOW)).toBeNull(); // minutes not supported -> re-ask
  });

  it("afternoon without a clock time yields a date but no time", () => {
    expect(parseDate("tomorrow afternoon", NOW)?.iso).toBe("2026-12-07");
    expect(parseTime("tomorrow afternoon", NOW)).toBeNull();
  });
});

describe("isFuture / formatSlot / addMinutes", () => {
  it("date in the past is not future; today with a past time is not future", () => {
    expect(isFuture("2026-12-05", null, NOW)).toBe(false);
    expect(isFuture("2026-12-06", null, NOW)).toBe(true); // today, no time yet
    expect(isFuture("2026-12-06", "09:00", NOW)).toBe(false); // today 9am < 10am
    expect(isFuture("2026-12-06", "15:00", NOW)).toBe(true);
    expect(isFuture("2026-12-07", "09:00", NOW)).toBe(true);
  });

  it("formats deterministically", () => {
    expect(formatSlot("2026-12-12", null)).toBe("Sat, Dec 12, 2026");
    expect(formatSlot("2026-12-12", "15:00")).toBe("Sat, Dec 12, 2026 at 15:00");
  });

  it("addMinutes wraps within the day", () => {
    expect(addMinutes("15:30", 30)).toBe("16:00");
    expect(addMinutes("23:45", 30)).toBeNull();
    expect(addMinutes("10:00", -30)).toBe("09:30");
  });
});
