import { ProviderError } from "./types";
import type { EmbeddingProvider, LLMProvider } from "./types";
import { RulesProvider } from "./llm/rules";
import { MockLLMProvider } from "./llm/mock";
import { OpenAICompatibleProvider } from "./llm/openai-compatible";
import { AnthropicProvider } from "./llm/anthropic";
import { MockEmbeddingProvider } from "./embedding/mock";
import { log } from "@/server/lib/logger";

/**
 * Provider factories (§11 + Phase 1 rules).
 *
 * Selection (LLM_PROVIDER):
 *   rules             -> DEFAULT. Local deterministic rules engine, no LLM,
 *                        no network, no keys (Phase 1).
 *   mock              -> legacy canned mock; kept for tests only.
 *   openai-compatible -> real adapter (explicit opt-in; requires LLM_API_KEY,
 *                        else typed error — never a silent fallback)
 *   anthropic         -> same, explicit opt-in
 *   auto (default)    -> rules
 *
 * RULE: this program answers with no LLM. The real adapters exist from an
 * earlier workstream but are never chosen implicitly.
 * No network calls at import time.
 */

let llmInstance: LLMProvider | null = null;
let embeddingInstance: EmbeddingProvider | null = null;
let rulesAnnounced = false;

export function resetProviderCache(): void {
  llmInstance = null;
  embeddingInstance = null;
  rulesAnnounced = false;
}

function resolveLLMKind(): "rules" | "mock" | "openai-compatible" | "anthropic" {
  const explicit = (process.env.LLM_PROVIDER ?? "auto").toLowerCase();

  if (explicit === "auto") return "rules";
  if (
    explicit === "rules" ||
    explicit === "mock" ||
    explicit === "openai-compatible" ||
    explicit === "anthropic"
  ) {
    return explicit;
  }
  throw new ProviderError(
    `Unknown LLM_PROVIDER "${explicit}". Use rules, mock, openai-compatible, anthropic, or auto.`,
    "provider_not_configured",
    false,
  );
}

export function getLLMProvider(): LLMProvider {
  if (llmInstance) return llmInstance;
  const kind = resolveLLMKind();

  if (kind === "rules") {
    llmInstance = new RulesProvider();
    if (!rulesAnnounced) {
      rulesAnnounced = true;
      log("provider.rules_active", { default: true, offline: true });
    }
    return llmInstance;
  }
  if (kind === "mock") {
    // legacy path — tests and explicit offline debugging only
    llmInstance = new MockLLMProvider();
    log("provider.mock_active", { explicit: true, legacy: true });
    return llmInstance;
  }
  // Explicit real adapters only — construction throws without a key.
  llmInstance =
    kind === "anthropic" ? new AnthropicProvider() : new OpenAICompatibleProvider();
  log("provider.real_active", { kind, model: llmInstance.model });
  return llmInstance;
}

export function getEmbeddingProvider(): EmbeddingProvider {
  if (embeddingInstance) return embeddingInstance;
  const kind = (process.env.EMBEDDING_PROVIDER ?? "auto").toLowerCase();
  const apiKey = process.env.LLM_API_KEY;

  if (kind === "mock" || (kind === "auto" && !apiKey)) {
    embeddingInstance = new MockEmbeddingProvider();
    return embeddingInstance;
  }
  throw new ProviderError(
    `Embedding provider "${kind}" is not configured yet; set EMBEDDING_PROVIDER=mock`,
    "provider_not_configured",
    false,
  );
}

/** For /api/health — never throws. */
export function providerStatus(): {
  llm: { name: string; model: string } | { error: string };
  embedding: { name: string; model: string; dimension: number } | { error: string };
} {
  let llm: { name: string; model: string } | { error: string };
  try {
    const p = getLLMProvider();
    llm = { name: p.name, model: p.model };
  } catch (e) {
    llm = { error: e instanceof Error ? e.message : "unknown error" };
  }
  let embedding:
    | { name: string; model: string; dimension: number }
    | { error: string };
  try {
    const p = getEmbeddingProvider();
    embedding = { name: p.name, model: p.model, dimension: p.dimension };
  } catch (e) {
    embedding = { error: e instanceof Error ? e.message : "unknown error" };
  }
  return { llm, embedding };
}
