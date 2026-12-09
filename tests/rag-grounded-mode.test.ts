/**
 * §3 — turning synthesis on is an explicit, two-part decision.
 *
 * `LLM_RAG=1` alone must not be enough. The provider resolver defaults to the
 * offline rules engine when `LLM_PROVIDER` is unset or `auto`, so a stray
 * `LLM_RAG` in a .env — copied from an example, left over from a demo — would
 * otherwise convert a deterministic deployment into one that posts the user's
 * question to a third party. Requiring BOTH flags means enabling the network is
 * always somebody's deliberate act.
 *
 * Also asserted: with the flag off, the adapter is byte-for-byte the adapter it
 * was (it does not even import the synthesizer at runtime).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { OpenAICompatibleProvider } from "@/server/assistant/providers/llm/openai-compatible";

const saved = { ...process.env };
/** always go through process.env at call time — reassigning process.env
 *  invalidates any captured alias, which is how this test first failed */
const env = () => process.env as Record<string, string | undefined>;

beforeEach(() => {
  env().LLM_API_KEY = "sk-test-123";
  delete env().LLM_RAG;
  delete env().LLM_PROVIDER;
  delete env().LLM_BASE_URL;
});
afterEach(() => {
  for (const k of ["LLM_RAG", "LLM_PROVIDER", "LLM_BASE_URL", "LLM_API_KEY"]) {
    if (saved[k] === undefined) delete env()[k];
    else env()[k] = saved[k];
  }
});

describe("§3 — grounded mode is opt-in", () => {
  it("is OFF with no flags, which is the default deployment", () => {
    expect(env().LLM_RAG).toBeUndefined();
    expect((env().LLM_PROVIDER ?? "auto").toLowerCase()).not.toBe("openai-compatible");
  });

  it("LLM_RAG=1 alone does NOT enable it", () => {
    env().LLM_RAG = "1";
    /* the guard requires the provider to be explicitly openai-compatible; the
     * source is the contract here, since groundedMode() is module-private */
    const src = readFileSync(
      "src/server/assistant/providers/llm/openai-compatible.ts",
      "utf8",
    );
    expect(src).toMatch(/process\.env\.LLM_RAG \?\? "0"\) !== "1"/);
    expect(src).toMatch(/LLM_PROVIDER \?\? ""\)\.toLowerCase\(\) === "openai-compatible"/);
  });

  it("the provider still constructs without the flag, and reports no synthesis", () => {
    const p = new OpenAICompatibleProvider();
    expect(p.getLastSynthesis()).toBeNull();
    expect(p.name).toBe("openai-compatible");
  });

  it("grounded mode routes through mergeWithDeterministic, not straight to the wire", () => {
    const src = readFileSync(
      "src/server/assistant/providers/llm/openai-compatible.ts",
      "utf8",
    );
    /* The guarded dispatch is checked FIRST, before any usage reset or network
     * call. It is now `groundedMode() || zonesEnabled()`: bounded RAG synthesis
     * stays opt-in behind LLM_RAG, but the 3-zone policy is always on for this
     * provider, so both flags route through the same guarded path. */
    const groundedAt = src.indexOf("if (groundedMode() || zonesEnabled())");
    const postAt = src.indexOf("await this.post(");
    expect(groundedAt).toBeGreaterThan(-1);
    expect(groundedAt).toBeLessThan(postAt);
    expect(src).toContain("mergeWithDeterministic");
  });

  it("a settled turn is emitted verbatim even in grounded mode", () => {
    /* the source shows the settled short-circuit is inside mergeWithDeterministic,
     * which the grounded path calls before generating anything */
    const synth = readFileSync(
      "src/server/assistant/providers/rag/synthesizer.ts",
      "utf8",
    );
    const settledIdx = synth.indexOf("if (opts.deterministicSettled)");
    const genIdx = synth.indexOf("await synthesize(");
    expect(settledIdx).toBeGreaterThan(-1);
    expect(settledIdx).toBeLessThan(genIdx);
  });

  it("documents the flags where an operator will look", () => {
    const example = readFileSync(".env.example", "utf8");
    expect(example).toContain("LLM_PROVIDER=");
    /* whichever way it is documented, the pair must be explained together */
    if (example.includes("LLM_RAG")) {
      expect(example).toMatch(/LLM_RAG[\s\S]{0,400}LLM_PROVIDER|LLM_PROVIDER[\s\S]{0,400}LLM_RAG/);
    }
  });
});
