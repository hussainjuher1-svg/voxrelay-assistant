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
/** Phase 3E: the language SLOT — the manager is waiting for this answer, so a
 * bare language name counts without a cue. */
const slot = (text: string) => extractSlots(text, NOW, { expectsLanguage: true });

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
    // one language -> pair with the default (config.booking.defaultLanguage)
    expect(extractSlots("a Bengali interpreter", NOW).slots.language).toBe("Bengali to English");
    expect(slot("bangla please").slots.language).toBe("Bengali to English");
    expect(slot("Arabic phone").slots.language).toBe("Arabic to Bengali");
    expect(slot("english").slots.language).toBe("English to Bengali");
    // two languages -> pair as written
    expect(extractSlots("English to Bengali", NOW).slots.language).toBe("English to Bengali");
    expect(extractSlots("Bengali-English", NOW).slots.language).toBe("Bengali to English");
    // Phase 3E: status comes from the registry, not a hardcoded list
    expect(slot("bengali").slots.languageStatus).toBe("supported");
    expect(slot("french").slots.languageStatus).toBe("on_request");
  });

  it("fuzzy-matches typos in supported languages", () => {
    const r = extractSlots("a bengli interpreter", NOW);
    expect(r.slots.language).toBe("Bengali to English");
    expect(r.slots.languageSupported).toBe(true);
  });

  it("a language we would have to request is captured as on_request, not a rejection", () => {
    // Phase 3E (A.3): on_request is a real answer — the manager offers a request
    const r = extractSlots("a Spanish phone interpreter", NOW);
    expect(r.slots.language).toBe("Spanish to Bengali");
    expect(r.slots.languageStatus).toBe("on_request");
    expect(r.slots.languageSupported).toBe(false);
    expect(r.slots.languageOnRequestNames).toEqual(["Spanish"]);
    expect(r.issues.filter((i) => i.field === "language")).toHaveLength(0);
    // the supported list is still available for wording, from the registry
    expect(SUPPORTED_LANGUAGE_NAMES).toContain("English");
    expect(SUPPORTED_LANGUAGE_NAMES).toContain("Bengali");
    expect(SUPPORTED_LANGUAGE_NAMES).toContain("Arabic");
  });

  it("'in <language>' form is caught too", () => {
    const r = extractSlots("we need interpreting in french", NOW);
    expect(r.slots.language).toBe("French to Bengali");
    expect(r.slots.languageStatus).toBe("on_request");
  });

  it("Phase 3E: a language we cannot arrange at all is an issue", () => {
    const r = slot("Klingon and English");
    expect(r.slots.language).toBeUndefined();
    expect(r.issues[0]?.field).toBe("language");
    expect(r.issues[0]?.reason).toContain("Klingon");
  });

  it("Phase 3E: the same language twice is asked again", () => {
    const r = slot("english to english");
    expect(r.slots.language).toBeUndefined();
    expect(r.issues[0]?.reason).toContain("one language");
  });

  it("Phase 3E: free text without a cue never starts the language slot", () => {
    for (const text of ["english breakfast", "i sell bangle", "french fries"]) {
      expect(extractSlots(text, NOW).slots.language, text).toBeUndefined();
    }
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
    /* R6.2: the message names the problem and shows an example. */
    expect(r.issues[0]?.reason).toContain("doesn't look like an email");
    expect(r.issues[0]?.reason).toContain("name@example.com");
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
    expect(r.slots.language).toBe("Spanish to Bengali"); // Phase 3E: on_request pair
    expect(r.slots.languageStatus).toBe("on_request");
    expect(r.slots.date).toBe("2026-12-07");
    expect(r.slots.time).toBe("15:00");
    expect(r.issues).toHaveLength(0);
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
