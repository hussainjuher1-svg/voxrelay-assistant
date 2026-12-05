import { describe, expect, it } from "vitest";
import {
  redactPii,
  REDACTED_EMAIL,
  REDACTED_PHONE,
  REDACTED_NAME,
} from "@/server/assistant/understand/redact";
import { detectLanguage } from "@/server/assistant/understand/language";

describe("redactPii (§12)", () => {
  it("redacts email addresses", () => {
    const out = redactPii("Reach me at john.smith@hospital.org thanks");
    expect(out).toContain(REDACTED_EMAIL);
    expect(out).not.toContain("john.smith@hospital.org");
  });

  it("redacts phone numbers with 10+ digits", () => {
    const out = redactPii("Call the ward on +880 1712-345678 please");
    expect(out).toContain(REDACTED_PHONE);
    expect(out).not.toContain("1712-345678");
  });

  it("redacts volunteered patient names", () => {
    const out = redactPii("The patient name is John Q. Public, room 4");
    expect(out).toContain(REDACTED_NAME);
    expect(out).not.toContain("John Q. Public");
  });

  it("does NOT strip ordinary sentences (over-strip trap)", () => {
    // Meaning must survive: no identifiers here.
    const out = redactPii("I see patients daily and I like my job");
    expect(out).toBe("I see patients daily and I like my job");
  });

  it("leaves plain short numbers alone", () => {
    const out = redactPii("What is the fee for a 30 minute session?");
    expect(out).toContain("30 minute");
    expect(out).not.toContain(REDACTED_PHONE);
  });

  it("keeps years/dates of policy questions intact (not DOB phrasing)", () => {
    const out = redactPii("Is the policy effective 2026-01-10?");
    expect(out).toContain("2026-01-10");
  });
});

describe("detectLanguage (§6.1)", () => {
  it("detects English (Latin script)", () => {
    expect(detectLanguage("Hello, how do I book an interpreter?")).toBe("en");
  });

  it("detects Bengali script", () => {
    expect(detectLanguage("আমি কি একজন দোভাষী বুক করতে পারি?")).toBe("bn");
  });

  it("detects Arabic script", () => {
    expect(detectLanguage("كيف أحجز مترجمًا؟")).toBe("ar");
  });

  it("defaults to English on empty input", () => {
    expect(detectLanguage("")).toBe("en");
  });

  it("picks the majority script on mixed input", () => {
    expect(detectLanguage("hello world مرحبا بالعالم")).toBe("ar");
  });
});
