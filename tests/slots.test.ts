/**
 * Phase 3 unit tests — slot extraction without an LLM (task 3).
 */
import { describe, expect, it } from "vitest";
import {
  extractSlots,
  sanitizeUserText,
  hasContact,
  contactOf,
  SUPPORTED_LANGUAGE_NAMES,
} from "../src/server/assistant/dialog/slots";

const NOW = new Date(2026, 11, 6, 10, 0, 0); // Sun 2026-12-06 10:00

describe("service type (keywords + synonyms)", () => {
  it("detects phone / video / on-site", () => {
    expect(extractSlots("a phone interpreter", NOW).slots.service).toBe("phone");
    expect(extractSlots("a call interpreter", NOW).slots.service).toBe("phone");
    expect(extractSlots("a video interpreter", NOW).slots.service).toBe("video");
    expect(extractSlots("telehealth interpreting", NOW).slots.service).toBe("video");
    expect(extractSlots("an on-site interpreter", NOW).slots.service).toBe("on-site");
    expect(extractSlots("in person interpreting", NOW).slots.service).toBe("on-site");
    expect(extractSlots("onsite help", NOW).slots.service).toBe("on-site");
  });

  it("no service words -> undefined", () => {
    expect(extractSlots("an interpreter please", NOW).slots.service).toBeUndefined();
  });
});

describe("language (list + fuzzy matching)", () => {
  it("supported languages are canonicalized", () => {
    // Phase 3D (change 2): one language -> pair with the default
    expect(extractSlots("a Bengali interpreter", NOW).slots.language).toBe("Bengali to English");
    expect(extractSlots("bangla please", NOW).slots.language).toBe("Bengali to English");
    expect(extractSlots("Arabic phone", NOW).slots.language).toBe("Arabic to Bengali");
    expect(extractSlots("english", NOW).slots.language).toBe("English to Bengali");
    // two languages -> pair as written
    expect(extractSlots("English to Bengali", NOW).slots.language).toBe("English to Bengali");
    expect(extractSlots("Bengali-English", NOW).slots.language).toBe("Bengali to English");
  });

  it("fuzzy-matches typos in supported languages", () => {
    const r = extractSlots("a bengli interpreter", NOW);
    expect(r.slots.language).toBe("Bengali to English");
    expect(r.slots.languageSupported).toBe(true);
  });

  it("unsupported language before 'interpreter' is extracted with an issue", () => {
    const r = extractSlots("a Spanish phone interpreter", NOW);
    expect(r.slots.language).toBe("Spanish");
    expect(r.slots.languageSupported).toBe(false);
    expect(r.issues[0]?.field).toBe("language");
    expect(r.issues[0]?.reason).toContain("Spanish");
    for (const name of SUPPORTED_LANGUAGE_NAMES) {
      expect(r.issues[0]?.reason).toContain(name);
    }
  });

  it("'in <language>' form is caught too", () => {
    const r = extractSlots("we need interpreting in french", NOW);
    expect(r.slots.language).toBe("French");
    expect(r.slots.languageSupported).toBe(false);
  });
});

describe("date + time + duration", () => {
  it("extracts tomorrow at 3pm", () => {
    const r = extractSlots("tomorrow at 3pm", NOW);
    expect(r.slots.date).toBe("2026-12-07");
    expect(r.slots.time).toBe("15:00");
    expect(r.issues).toHaveLength(0);
  });

  it("extracts a past date as an issue", () => {
    const r = extractSlots("on 2026-12-01 at 3pm", NOW);
    expect(r.issues.some((i) => i.field === "date")).toBe(true);
    expect(r.slots.date).toBeUndefined();
  });

  it("extracts a past time today as an issue", () => {
    const r = extractSlots("today at 9am", NOW);
    expect(r.issues.some((i) => i.field === "time")).toBe(true);
    expect(r.slots.time).toBeUndefined();
  });

  it("duration in hours and minutes", () => {
    expect(extractSlots("for 1 hour", NOW).slots.durationMinutes).toBe(60);
    expect(extractSlots("for 90 min", NOW).slots.durationMinutes).toBe(90);
    expect(extractSlots("30 minutes", NOW).slots.durationMinutes).toBe(30);
  });
});

describe("email + phone + name", () => {
  it("valid email and phone", () => {
    const r = extractSlots("reach me at user@example.com or +1 415 555 2671", NOW);
    expect(r.slots.email).toBe("user@example.com");
    // Phase 3D (change 4): stored as E.164 after libphonenumber validation
    expect(r.slots.phone).toBe("+14155552671");
    expect(hasContact(r.slots)).toBe(true);
    expect(contactOf(r.slots)).toBe("user@example.com");
  });

  it("invalid email -> issue with reason, not a slot", () => {
    const r = extractSlots("my email is user@example", NOW);
    expect(r.slots.email).toBeUndefined();
    expect(r.issues[0]?.field).toBe("email");
    expect(r.issues[0]?.reason).toContain("valid email");
  });

  it("invalid phone -> issue", () => {
    const r = extractSlots("call me on 12345", NOW);
    expect(r.slots.phone).toBeUndefined();
    expect(r.issues.some((i) => i.field === "phone")).toBe(true);
  });

  it('name after "my name is"', () => {
    expect(extractSlots("my name is Amara", NOW).slots.name).toBe("Amara");
    expect(extractSlots("hello", NOW).slots.name).toBeUndefined();
  });
});

describe("every field in one message", () => {
  it('"book a Spanish phone interpreter tomorrow at 3pm" fills four slots', () => {
    const r = extractSlots("book a Spanish phone interpreter tomorrow at 3pm", NOW);
    expect(r.slots.service).toBe("phone");
    expect(r.slots.language).toBe("Spanish");
    expect(r.slots.date).toBe("2026-12-07");
    expect(r.slots.time).toBe("15:00");
    // Spanish is unsupported -> issue alongside the good slots
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.field).toBe("language");
  });

  it("everything valid: service+language+date+time+contact in one message", () => {
    const r = extractSlots(
      "book a Bengali video interpreter tomorrow at 3pm, email user@example.com",
      NOW,
    );
    expect(r.issues).toHaveLength(0);
    expect(r.slots.service).toBe("video");
    expect(r.slots.language).toBe("Bengali to English");
    expect(r.slots.date).toBe("2026-12-07");
    expect(r.slots.time).toBe("15:00");
    expect(r.slots.email).toBe("user@example.com");
  });
});

describe("sanitizeUserText (task 7: user text is data)", () => {
  it("strips control characters and caps length", () => {
    expect(sanitizeUserText("hi\u0000\u0007 there")).toBe("hi there");
    expect(sanitizeUserText("x".repeat(500), 10)).toHaveLength(10);
  });

  it("keeps ordinary text (including quotes/emoji) intact", () => {
    expect(sanitizeUserText('say "hello" 👋')).toBe('say "hello" 👋');
  });
});
