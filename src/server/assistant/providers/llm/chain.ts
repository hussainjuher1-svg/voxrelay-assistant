/**
 * The $0 multi-provider fallback chain.
 *
 *   Gemini Flash (Google AI Studio, free tier)
 *        │  429 / timeout / 5xx / network
 *        ▼
 *   Groq (llama-3.3-70b-versatile, free tier)
 *        │  429 / timeout / 5xx / network / not configured
 *        ▼
 *   the local rules engine (always answers, no network, no key)
 *
 * WHY A CHAIN AND NOT RETRIES
 * Retrying the same provider after a 429 is how you turn a 60-second outage into
 * a three-minute one: the free-tier limit is per account, so the retry is
 * competing with the request that just failed. A different provider has a
 * different quota. Retries still happen (bounded, inside one provider) because a
 * single 429 is often a burst; the chain is what covers a real limit.
 *
 * WHAT MUST NOT HAPPEN
 * A provider with no key is NOT a failure — it is simply absent from the chain.
 * That is what makes `LLM_PROVIDER=openai-compatible` usable on a machine with
 * only GEMINI_API_KEY, only GROQ_API_KEY, both, or (degraded but sane) neither,
 * and it is why the final backup is the rules engine rather than an error.
 *
 * The chain never logs a key, and never puts one in a message.
 */
import { assistantConfig } from "../../config";
import { log } from "@/server/lib/logger";
import { ProviderError } from "../types";

export type ProviderId = "gemini" | "groq";

type RouteSpec = (typeof assistantConfig.fallback.chain)[number];

export type ChainRoute = {
  id: ProviderId;
  apiKey: string;
  baseUrl: string;
  model: string;
};

/**
 * Which providers have a key, in preference order.
 *
 * Empty is a normal, supported answer: it means "no cloud model is configured",
 * and the caller falls back to the rules engine.
 */
export function configuredRoutes(): ChainRoute[] {
  const out: ChainRoute[] = [];
  for (const spec of assistantConfig.fallback.chain as readonly RouteSpec[]) {
    const key = (process.env[spec.envKey] ?? "").trim();
    if (!key) continue;
    out.push({
      id: spec.id,
      apiKey: key,
      /* env override first, so a self-hosted or proxied endpoint works without
       * a code change */
      baseUrl: (
        (process.env[spec.envBaseUrl] ?? "").trim() || spec.baseUrl
      ).replace(/\/+$/, ""),
      model: (process.env[spec.envModel] ?? "").trim() || spec.model,
    });
  }
  return out;
}

/** Stable description of what is configured — safe for logs and /api/health. */
export function chainStatus(): Array<{
  id: ProviderId;
  model: string;
  configured: boolean;
}> {
  const byId = new Map(configuredRoutes().map((r) => [r.id, r]));
  return (assistantConfig.fallback.chain as readonly RouteSpec[]).map((spec) => ({
    id: spec.id,
    model: (process.env[spec.envModel] ?? "").trim() || spec.model,
    configured: byId.has(spec.id),
  }));
}

/**
 * Should this error move us to the NEXT provider?
 *
 * Yes for the things another provider can plausibly fix: rate limits, timeouts,
 * 5xx, and "could not reach it". No for the things that would follow us
 * everywhere: bad credentials (a key problem, not a capacity problem), a
 * malformed request, or a schema failure. Escalating on those just multiplies
 * the bill of goods while the user waits.
 */
export function isFailoverError(err: unknown): boolean {
  if (!(err instanceof ProviderError)) return false;
  if (err.code === "provider_rate_limited") return true;
  if (err.code === "provider_timeout") return true;
  if (err.code === "provider_unavailable") return true;
  /* a provider that answered with something unusable is worth trying elsewhere;
   * one that rejected our credentials is not */
  return false;
}

export type ChainAttempt<T> =
  | { ok: true; value: T; provider: ProviderId }
  | { ok: false; errors: Array<{ provider: ProviderId; code: string }> };

/**
 * Run `attempt` against each configured provider until one succeeds.
 *
 * `attempt` is given the route and is expected to do its own bounded retries
 * within that provider; the chain only decides when to move on. The caller gets
 * every failure it saw, in order, so a 503 from Gemini and a 429 from Groq are
 * both visible instead of being flattened into one vague error.
 */
export async function runChain<T>(
  attempt: (route: ChainRoute) => Promise<T>,
): Promise<ChainAttempt<T>> {
  const routes = configuredRoutes();
  if (routes.length === 0) return { ok: false, errors: [] };

  const errors: Array<{ provider: ProviderId; code: string }> = [];
  for (const route of routes) {
    try {
      const value = await attempt(route);
      if (errors.length > 0) {
        log("llm.fallback_recovered", {
          provider: route.id,
          model: route.model,
          after: errors,
        });
      }
      return { ok: true, value, provider: route.id };
    } catch (err) {
      const code = err instanceof ProviderError ? err.code : "provider_bad_response";
      errors.push({ provider: route.id, code });
      log("llm.fallback_skip", { provider: route.id, code });
      if (!isFailoverError(err)) {
        /* not something the next provider would fix — stop, and let the caller
         * surface it. The rules engine is still the final answer. */
        break;
      }
    }
  }
  log("llm.fallback_exhausted", { errors });
  return { ok: false, errors };
}
