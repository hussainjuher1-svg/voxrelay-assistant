import { ProviderError } from "./types";
import type { EmbeddingProvider, LLMProvider } from "./types";
import { MockLLMProvider } from "./llm/mock";
import { MockEmbeddingProvider } from "./embedding/mock";

/**
 * Provider factories (§11).
 * - Default to Mock when no key is set — zero paid keys required.
 * - Real providers (openai-compatible, anthropic) arrive at M4 and are
 *   selected only through environment variables.
 * - No network calls at import time.
 *
 * ASSUMPTION (M4 will replace these stubs):
 *   LLM_PROVIDER = mock | openai-compatible | anthropic
 *   EMBEDDING_PROVIDER = mock | openai-compatible   (Anthropic has no
 *   embeddings endpoint, so embeddings are configured separately)
 */

let llmInstance: LLMProvider | null = null;
let embeddingInstance: EmbeddingProvider | null = null;

export function getLLMProvider(): LLMProvider {
  if (llmInstance) return llmInstance;
  const kind = (process.env.LLM_PROVIDER ?? "auto").toLowerCase();
  const apiKey = process.env.LLM_API_KEY;

  if (kind === "mock" || (kind === "auto" && !apiKey)) {
    llmInstance = new MockLLMProvider();
    return llmInstance;
  }
  if (kind === "openai-compatible") {
    throw new ProviderError(
      "OpenAI-compatible adapter lands in milestone M4 (set LLM_PROVIDER=mock meanwhile)",
      "provider_not_configured",
      false,
    );
  }
  if (kind === "anthropic") {
    throw new ProviderError(
      "Anthropic adapter lands in milestone M4 (set LLM_PROVIDER=mock meanwhile)",
      "provider_not_configured",
      false,
    );
  }
  // auto + key present, or unknown value: not wired yet
  throw new ProviderError(
    `LLM provider "${kind}" is not available yet; use LLM_PROVIDER=mock`,
    "provider_not_configured",
    false,
  );
}

export function getEmbeddingProvider(): EmbeddingProvider {
  if (embeddingInstance) return embeddingInstance;
  const kind = (process.env.EMBEDDING_PROVIDER ?? "auto").toLowerCase();
  const apiKey = process.env.LLM_API_KEY; // shared key; embeddings configured separately

  if (kind === "mock" || (kind === "auto" && !apiKey)) {
    embeddingInstance = new MockEmbeddingProvider();
    return embeddingInstance;
  }
  throw new ProviderError(
    `Embedding provider "${kind}" lands in milestone M4; use EMBEDDING_PROVIDER=mock`,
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
