/**
 * UI-2 — the tests behind the "live steps" line.
 *
 * These are UI tests: they say nothing about what the assistant answers. What
 * they pin down is the honesty rule the brief is strict about —
 *
 *   "Never invent steps that did not run", and
 *   "if a reply takes under 300 ms, show no thinking state at all".
 *
 * The step log itself comes from the engine and is not modified here.
 */
import { describe, expect, it } from "vitest";
import {
  THINKING_THRESHOLD_MS,
  confidenceBand,
  formatMs,
  groupSteps,
  knownMs,
  shouldShowThinking,
  type RawStep,
} from "@/components/chat/steps";
import {
  BAND_LABEL,
  INTENT_LABEL,
  PANEL_TITLE,
  STEP_LABELS,
  THINKING_LABEL,
  TRACE_LABEL,
  TRACE_TITLE,
  intentLabel,
} from "@/components/chat/step-labels";

const step = (over: Partial<RawStep> = {}): RawStep => ({
  step: "detect_intent",
  action: null,
  ms: 3,
  ok: true,
  ...over,
});

describe("groupSteps — only phases that actually ran", () => {
  it("a knowledge answer has understanding, knowledge and writing", () => {
    const phases = groupSteps([
      step({ step: "normalize", ms: 0 }),
      step({ step: "detect_intent", ms: 46 }),
      step({ step: "route_precedence", ms: 0 }),
      step({ step: "choose_action", action: "retrieve", ms: 52 }),
      step({ step: "execute", action: "retrieve", ms: 11 }),
      step({ step: "build_reply", action: "final", ms: 2 }),
    ]);
    expect(phases.map((p) => p.key)).toEqual(["understanding", "knowledge", "writing"]);
    expect(phases.find((p) => p.key === "knowledge")!.ms).toBe(63);
    expect(phases.find((p) => p.key === "understanding")!.ms).toBe(46);
  });

  it("a plain greeting has no knowledge and no availability phase", () => {
    const phases = groupSteps([
      step({ step: "normalize", ms: 0 }),
      step({ step: "detect_intent", ms: 4 }),
      step({ step: "choose_action", action: "reply", ms: 0 }),
      step({ step: "build_reply", action: "reply", ms: 1 }),
    ]);
    expect(phases.map((p) => p.key)).toEqual(["understanding", "writing"]);
    expect(phases.some((p) => p.key === "knowledge")).toBe(false);
    expect(phases.some((p) => p.key === "availability")).toBe(false);
  });

  it("a booking availability check adds that phase, and only then", () => {
    const phases = groupSteps([
      step({ step: "detect_intent", ms: 5 }),
      step({ step: "execute", action: "check_availability", ms: 12 }),
      step({ step: "build_reply", action: "reply", ms: 0 }),
    ]);
    expect(phases.map((p) => p.key)).toEqual(["understanding", "availability", "writing"]);
  });

  it("a safety answer shows a safety phase", () => {
    const phases = groupSteps([
      step({ step: "detect_intent", ms: 2 }),
      step({ step: "choose_action", action: "safety_medicine", ms: 1 }),
      step({ step: "build_reply", action: "final", ms: 0 }),
    ]);
    expect(phases.map((p) => p.key)).toContain("safety");
  });

  it("steps whose tool we cannot name in the user's language are dropped, not guessed", () => {
    const phases = groupSteps([step({ step: "execute", action: "some_future_tool", ms: 40 })]);
    expect(phases).toEqual([]);
  });

  it("no steps at all means no panel at all", () => {
    expect(groupSteps([])).toEqual([]);
    expect(groupSteps(null)).toEqual([]);
    expect(groupSteps(undefined)).toEqual([]);
  });

  it("keeps the engine's own durations, including zero", () => {
    const phases = groupSteps([
      step({ step: "normalize", ms: 0 }),
      step({ step: "build_reply", action: "final", ms: 0 }),
    ]);
    expect(knownMs(phases)).toBe(0);
    expect(formatMs(0)).toBe("<1 ms");
  });
});

describe("shouldShowThinking — the 300 ms rule", () => {
  it("is off below the threshold", () => {
    expect(THINKING_THRESHOLD_MS).toBe(300);
    expect(shouldShowThinking(0, false)).toBe(false);
    expect(shouldShowThinking(299, false)).toBe(false);
  });

  it("is on at the threshold and while genuinely waiting", () => {
    expect(shouldShowThinking(300, false)).toBe(true);
    expect(shouldShowThinking(1200, false)).toBe(true);
  });

  it("is off the moment text is streaming", () => {
    expect(shouldShowThinking(5000, true)).toBe(false);
  });
});

describe("confidence bands", () => {
  it("maps the engine's number to a band a person can read", () => {
    expect(confidenceBand(0.95)).toBe("high");
    expect(confidenceBand(0.8)).toBe("high");
    expect(confidenceBand(0.79)).toBe("medium");
    expect(confidenceBand(0.55)).toBe("medium");
    expect(confidenceBand(0.45)).toBe("low");
    expect(confidenceBand(null)).toBe("low");
    expect(confidenceBand(undefined)).toBe("low");
    expect(confidenceBand(Number.NaN)).toBe("low");
  });
});

describe("labels", () => {
  it("every phase has a label in all three tones", () => {
    for (const tone of ["casual", "neutral", "formal"] as const) {
      for (const phase of ["understanding", "safety", "knowledge", "availability", "writing"] as const) {
        expect(STEP_LABELS[tone][phase]).toBeTruthy();
      }
      expect(THINKING_LABEL[tone]).toBeTruthy();
    }
  });

  it("the tones are actually different, not three copies of one string", () => {
    const casual = Object.values(STEP_LABELS.casual).join("|");
    const formal = Object.values(STEP_LABELS.formal).join("|");
    expect(casual).not.toBe(formal);
    expect(THINKING_LABEL.casual).not.toBe(THINKING_LABEL.formal);
  });

  it("the neutral tone is the one the brief quotes for knowledge", () => {
    expect(STEP_LABELS.neutral.knowledge).toBe("Looking this up");
    expect(STEP_LABELS.casual.knowledge.toLowerCase()).toContain("checking");
    expect(STEP_LABELS.formal.understanding.toLowerCase()).toContain("reviewing");
  });

  it("intent names are shown in plain words, and unknown ones degrade readably", () => {
    expect(intentLabel("booking_request")).toBe("a booking request");
    expect(intentLabel("some_new_intent")).toBe("some new intent");
    expect(intentLabel(null)).toBe("not recorded");
    expect(INTENT_LABEL.definition).toBeTruthy();
  });

  it("has no machine-translated Bengali: R4 ships reviewed labels", () => {
    /* The brief allows Bengali labels once R4 delivers reviewed translations.
     * Until then the data file must not contain a guessed Bengali string. */
    const all = JSON.stringify({ STEP_LABELS, THINKING_LABEL, BAND_LABEL });
    expect(/[\u0980-\u09FF]/.test(all)).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* R7 A6 — one panel title everywhere                                  */
/* ------------------------------------------------------------------ */

describe("R7 A6: the trace panel has exactly one name", () => {
  /* thinking-trace renders TRACE_TITLE[tone] / TRACE_LABEL[tone] directly, so
   * pinning the maps pins every place the title is shown. The .tsx is not
   * imported here: the node test runner has no JSX transform. */
  it("the panel title is \"How I answered\" for every tone", () => {
    for (const tone of ["casual", "neutral", "formal"] as const) {
      expect(TRACE_LABEL[tone]).toBe("How I answered");
      expect(TRACE_TITLE[tone]).toBe("How I answered");
    }
    expect(PANEL_TITLE).toBe("How I answered");
  });

  it("no other title ships for the same panel", () => {
    /* the two strings that used to be the panel's name under other tones */
    const all = Object.values(TRACE_LABEL).concat(Object.values(TRACE_TITLE));
    expect(all.some((t) => /What I did for this one|How this answer was produced/.test(t))).toBe(false);
  });
});
