import { ProviderError } from "./types";
import type { EmbeddingProvider, LLMProvider } from "./types";
import { MockLLMProvider } from "./llm/mock";
import { OpenAICompatibleProvider } from "./llm/openai-compatible";
import { AnthropicProvider } from "./llm/anthropic";
import { MockEmbeddingProvider } from "./embedding/mock";
import { log } from "@/server/lib/logger";

/**
 * Provider factories (§11).
 *
 * Selection (LLM_PROVIDER):
 *   mock              -> offline mock (explicit choice)
 *   openai-compatible -> real; requires LLM_API_KEY (else typed error, NO mock fallback)
 *   anthropic         -> real; requires LLM_API_KEY (else typed error, NO mock fallback)
 *   auto (default)    -> LLM_API_KEY set? real (anthropic if LLM_MODEL starts
 *                        with "claude", else openai-compatible) : mock
 *
 * RULE: when a key is configured the mock is never chosen silently; a failed
 * real call surfaces a visible error instead of falling back.
 * No network calls at import time.
 */

let llmInstance: LLMProvider | null = null;
let embeddingInstance: EmbeddingProvider | null = null;
let mockAnnounced = false;

export function resetProviderCache(): void {
  llmInstance = null;
  embeddingInstance = null;
  mockAnnounced = false;
}

function resolveLLMKind(): "mock" | "openai-compatible" | "anthropic" {
  const explicit = (process.env.LLM_PROVIDER ?? "auto").toLowerCase();
  const apiKey = process.env.LLM_API_KEY;

  if (explicit === "mock") return "mock";
  if (explicit === "openai-compatible" || explicit === "anthropic") {
    return explicit;
  }
  if (explicit !== "auto") {
    throw new ProviderError(
      `Unknown LLM_PROVIDER "${explicit}". Use mock, openai-compatible, anthropic, or auto.`,
      "provider_not_configured",
      false,
    );
  }
  // auto
  if (!apiKey) {
    return "mock";
  }
  const model = (process.env.LLM_MODEL ?? "").toLowerCase();
  return model.startsWith("claude") ? "anthropic" : "openai-compatible";
}

export function getLLMProvider(): LLMProvider {
  if (llmInstance) return llmInstance;
  const kind = resolveLLMKind();

  if (kind === "mock") {
    llmInstance = new MockLLMProvider();
    if (!mockAnnounced) {
      mockAnnounced = true;
      const hasKey = Boolean(process.env.LLM_API_KEY);
      log("provider.mock_active", {
        reason: hasKey
          ? "LLM_PROVIDER=mock explicitly set"
          : "no LLM_API_KEY configured",
        offline: true,
      });
    }
    return llmInstance;
  }
  // Real providers: construction throws if the key is missing — the chat
  // surfaces this as a visible error. We never fall back to the mock here.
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
