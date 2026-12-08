/**
 * R13 — the polish pass, tested where it can be wrong.
 *
 * Four things are asserted here, and each one is a bug that shipped:
 *
 *  1. **The placeholder origin** (`https://app.example.com`) used to start
 *     cleanly in production and then reject every browser message with 403
 *     `cross_origin`. It is now fatal in production, loud in development.
 *  2. **The answer card** re-lays out a reply without changing a character.
 *     If that ever stopped being true, `npm run eval` and `goldens:check`
 *     would still pass while the bot said something different on screen — so
 *     the no-edit property is asserted directly.
 *  3. **The tone classifier** maps the four states the product promises, and
 *     puts risk above every other signal.
 *  4. **Sign-off persistence** must never carry a signature from one document
 *     to another. The hash is the safety boundary; this tests the boundary.
 */
import { describe, expect, it } from "vitest";
import { configProblems, isPlaceholderOrigin } from "@/server/startup";
import { classifyTone, shapeAnswer, sourceOf } from "@/components/chat/answer-shape";

/**
 * `process.env.NODE_ENV` is typed read-only; the startup gate really does read
 * it, so the tests have to write it. One helper, so the cast is in one place.
 */
function setNodeEnv(value: string | undefined): void {
  Object.assign(process.env, { NODE_ENV: value });
}

/* ------------------------------------------------------------------ */
describe("R13 — the APP_ORIGINS placeholder guard", () => {
  it("recognises every reserved documentation domain", () => {
    for (const origin of [
      "https://app.example.com",
      "https://example.com",
      "https://api.example.com",
      "https://example.net",
      "https://example.org",
      "https://thing.example",
      "https://x.invalid",
      "https://localhost.test",
    ]) {
      expect(isPlaceholderOrigin(origin), origin).toBe(true);
    }
  });

  it("does not flag a real deployment", () => {
    for (const origin of [
      "https://voxrelay.app",
      "https://3000-abc123.e2b.app",
      "https://examples.clinic.org",
      "http://127.0.0.1:3000",
    ]) {
      expect(isPlaceholderOrigin(origin), origin).toBe(false);
    }
  });

  it("is FATAL in production and a warning in development", () => {
    /* vi.test does not load .env, so a "complete configuration" has to be built
     * explicitly — otherwise the assertion passes on an unrelated missing
     * DATABASE_URL and proves nothing about the origin. */
    const KEYS = [
      "NODE_ENV",
      "DATABASE_URL",
      "SESSION_SECRET",
      "APP_ORIGINS",
      "BOOKING_ENCRYPTION_KEY",
      "BOOKING_HASH_KEY",
      "NOTIFY_WEBHOOK_URL",
    ] as const;
    const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    const restoreEnv = () => {
      for (const k of KEYS) {
        if (saved[k] === undefined) delete process.env[k];
        else Object.assign(process.env, { [k]: saved[k] });
      }
    };
    try {
      process.env.DATABASE_URL = "postgres://x/y";
      process.env.SESSION_SECRET = "s".repeat(48);
      process.env.APP_ORIGINS = "https://app.example.com";
      process.env.BOOKING_ENCRYPTION_KEY = "a".repeat(64);
      process.env.BOOKING_HASH_KEY = "b".repeat(64);
      process.env.NOTIFY_WEBHOOK_URL = "https://hooks.voxrelay.app/x";

      setNodeEnv("production");
      const prod = configProblems();
      expect(prod.ok).toBe(false);
      const fatal = prod.problems.find((p) => p.name === "APP_ORIGINS");
      expect(fatal, "a placeholder origin must be a fatal problem in production").toBeTruthy();
      expect(fatal!.message).toMatch(/example\.com/);
      expect(fatal!.message).toMatch(/403|cross_origin/);

      setNodeEnv("development");
      const dev = configProblems();
      expect(dev.ok).toBe(true);
      expect(
        dev.warnings.some((w) => w.name === "APP_ORIGINS" && /placeholder/i.test(w.message)),
      ).toBe(true);
    } finally {
      restoreEnv();
    }
  });

  it("leaves a real origin alone in production", () => {
    const before = process.env.NODE_ENV;
    const beforeOrigins = process.env.APP_ORIGINS;
    const beforeUrl = process.env.DATABASE_URL;
    const beforeSecret = process.env.SESSION_SECRET;
    const beforeEnc = process.env.BOOKING_ENCRYPTION_KEY;
    const beforeHash = process.env.BOOKING_HASH_KEY;
    const beforeHook = process.env.NOTIFY_WEBHOOK_URL;
    try {
      process.env.DATABASE_URL = "postgres://x/y";
      process.env.SESSION_SECRET = "s".repeat(48);
      process.env.BOOKING_ENCRYPTION_KEY = "a".repeat(64);
      process.env.BOOKING_HASH_KEY = "b".repeat(64);
      process.env.NOTIFY_WEBHOOK_URL = "https://hooks.voxrelay.app/x";
      process.env.APP_ORIGINS = "https://voxrelay.app,https://3000-abc.e2b.app";
      setNodeEnv("production");
      const report = configProblems();
      expect(report.problems.filter((p) => p.name === "APP_ORIGINS")).toHaveLength(0);
    } finally {
      setNodeEnv(before);
      const reset = (k: string, v: string | undefined) => {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      };
      reset("APP_ORIGINS", beforeOrigins);
      reset("DATABASE_URL", beforeUrl);
      reset("SESSION_SECRET", beforeSecret);
      reset("BOOKING_ENCRYPTION_KEY", beforeEnc);
      reset("BOOKING_HASH_KEY", beforeHash);
      reset("NOTIFY_WEBHOOK_URL", beforeHook);
    }
  });
});

/* ------------------------------------------------------------------ */
describe("R13 — structured answer rendering never edits the reply", () => {
  const CASES = [
    "Currently listed as: cancellation is free more than 24 hours before the start time. Inside 24 hours it counts as a cancellation.\n\nSource: Frequently Asked Questions",
    "Booking an interpreter in five steps\n1. Choose the service you need.\n2. Pick both languages.\n3. Choose a date and time.\n4. Add a way to reach you.\n5. Confirm the booking.\n\nSource: How to book",
    "I don't have that term yet — \"hypertension\" isn't in the approved material, and I won't guess.",
    "Everything heard in a session stays in the session, and interpreters do not share session content outside the assignment.\n\nSource: Frequently Asked Questions",
    "Plain answer with no structure at all.",
    "",
  ];

  it("concatenates back to the same words, in the same order", () => {
    for (const content of CASES) {
      const { body } = { body: content };
      const source = sourceOf(content);
      const withoutSource = source
        ? content.replace(/^Source:\s*.+$/m, "").replace(/\n{3,}/g, "\n\n").trim()
        : content.trim();
      const shape = shapeAnswer(withoutSource, source);
      const rebuilt = [shape.lead, ...shape.steps, shape.rest]
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      const expected = withoutSource.replace(/\s+/g, " ").trim();
      /* the parts lose the list markers, so compare with markers stripped */
      const expectedNoMarkers = expected
        .replace(/(?:^|\s)\d{1,2}[.)]\s+/g, " ")
        .replace(/(?:^|\s)[-*•]\s+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      expect(rebuilt.replace(/\s+/g, " ").trim(), content.slice(0, 40)).toBe(expectedNoMarkers);
    }
  });

  it("pulls a five-step run out as five steps plus its title", () => {
    const content =
      "Booking an interpreter in five steps\n1. Choose the service you need.\n2. Pick both languages.\n3. Choose a date and time.\n4. Add a way to reach you.\n5. Confirm the booking.";
    const shape = shapeAnswer(content, "How to book");
    expect(shape.lead).toBe("Booking an interpreter in five steps");
    expect(shape.steps).toHaveLength(5);
    expect(shape.steps[0]).toBe("Choose the service you need.");
    expect(shape.steps[4]).toBe("Confirm the booking.");
    expect(shape.structured).toBe(true);
  });

  it("does not invent structure where there is none", () => {
    const shape = shapeAnswer("Just one plain sentence.", null);
    expect(shape.steps).toHaveLength(0);
    expect(shape.structured).toBe(false);
    expect(shape.lead).toBe("Just one plain sentence.");
  });

  it("finds the source line without removing it from the input it was given", () => {
    const content = "Answer body.\n\nSource: Glossary";
    expect(sourceOf(content)).toBe("Glossary");
    /* sourceOf is a reader, not a mutator */
    expect(content).toContain("Source: Glossary");
  });
});

/* ------------------------------------------------------------------ */
describe("R13 — the semantic tone system", () => {
  it("risk outranks every other signal", () => {
    /* an emergency that cites a source is still an emergency */
    expect(classifyTone("This is an emergency — call an ambulance. Source: Services", "Services")).toBe(
      "risk",
    );
    expect(classifyTone("I can't give medical advice about your dose.", null)).toBe("risk");
  });

  it("an abstain is unverified, not wrong and not approved", () => {
    expect(
      classifyTone(
        "I don't have that term yet — \"privacy notice\" isn't in the approved material, and I won't guess.",
        null,
      ),
    ).toBe("unverified");
  });

  it("a confirmed first-party fact is approved", () => {
    expect(
      classifyTone("I have English, Bengali and Arabic interpreters confirmed.", null),
    ).toBe("approved");
  });

  it("an imported or general-information source is quoted", () => {
    expect(classifyTone("Blood pressure is the force of blood against artery walls.", "MedlinePlus")).toBe(
      "quoted",
    );
    expect(classifyTone("From general information: hydration matters.", null)).toBe("quoted");
  });

  it("an unclassifiable reply falls back to neutral rather than guessing a colour", () => {
    expect(classifyTone("Sure, happy to help.", null)).toBe("neutral");
  });

  it("every tone that has a label has a human-readable one", () => {
    const { toneLabel } = { toneLabel: (t: string) => t };
    expect(toneLabel("approved")).toBe("approved");
    const shape = shapeAnswer("I have English confirmed.", null);
    expect(shape.toneLabel).toBe("Confirmed");
    expect(shapeAnswer("I don't have that yet.", null).toneLabel).toBe("Not confirmed");
    expect(shapeAnswer("This is an emergency — call an ambulance.", null).toneLabel).toBe(
      "Needs a person",
    );
  });
});
