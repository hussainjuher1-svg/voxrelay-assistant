import { describe, expect, it } from "vitest";
import { assistantConfig, EMBEDDING_DIM } from "@/server/assistant/config";

describe("assistant config (all thresholds live here)", () => {
  it("uses the spec constants for retrieval", () => {
    expect(assistantConfig.retrieval.rrfK).toBe(60); // §6.3
    expect(assistantConfig.retrieval.evidenceBudgetTokens).toBe(3500); // §6.6
    expect(assistantConfig.retrieval.expansionMaxQueries).toBe(3); // §6.2
    expect(assistantConfig.retrieval.rerankTopK).toBeGreaterThanOrEqual(6);
    expect(assistantConfig.retrieval.rerankTopK).toBeLessThanOrEqual(8);
  });

  it("caps messages at 1,000 characters (§12)", () => {
    expect(assistantConfig.maxMessageLength).toBe(1000);
  });

  it("keeps the last 4 turns and summarizes every 4 turns (§15)", () => {
    expect(assistantConfig.memory.historyTurns).toBe(4);
    expect(assistantConfig.memory.summaryEveryTurns).toBe(4);
  });

  it("uses temperature 0.2 for evidence modes and 0.6 for casual modes (§13)", () => {
    expect(assistantConfig.temperature.platform_fact).toBe(0.2);
    expect(assistantConfig.temperature.domain).toBe(0.2);
    expect(assistantConfig.temperature.social).toBe(0.6);
    expect(assistantConfig.temperature.general).toBe(0.6);
  });

  it("records gate calibration state — thresholds must be calibrated at M7 (§16)", () => {
    expect(assistantConfig.retrieval.gate.calibration.status).toBeOneOf([
      "uncalibrated",
      "calibrated",
    ]);
    expect(assistantConfig.router.calibration.status).toBeOneOf([
      "uncalibrated",
      "calibrated",
    ]);
    // Until calibrated, the state must honestly say so.
    if (assistantConfig.retrieval.gate.calibration.status === "uncalibrated") {
      expect(assistantConfig.retrieval.gate.calibration.calibratedAt).toBeNull();
    }
  });

  it("has a positive embedding dimension", () => {
    expect(EMBEDDING_DIM).toBeGreaterThan(0);
    expect(Number.isInteger(EMBEDDING_DIM)).toBe(true);
  });

  it("has retention default of 90 days (§17)", () => {
    expect(assistantConfig.retentionDays).toBe(90);
  });
});
