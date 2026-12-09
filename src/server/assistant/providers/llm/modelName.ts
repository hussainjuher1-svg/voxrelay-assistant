/**
 * WHICH MODEL A PROVIDER IS ACTUALLY CALLING — one rule, both adapters.
 *
 * `model` is not decoration. It is sent with every request, printed in the
 * startup log, reported by `/api/health`, and shown in the debug panel. A
 * deployment configured the documented $0 way — GEMINI_API_KEY and GEMINI_MODEL,
 * no LLM_API_KEY, no LLM_MODEL — used to announce and call `gpt-4o-mini`, a
 * model that key cannot serve, while the chain listed `gemini-2.5-flash` as its
 * first route. The log and the runtime disagreed, and the runtime was wrong.
 *
 * The rule, in order:
 *   1. LLM_MODEL, when set. The operator named a model, so it wins — and it is
 *      the legacy OpenAI-compatible endpoint's model, so it needs the legacy key
 *      to be reachable. (The chain lists it as `legacy`, not as the first route.)
 *   2. Otherwise the first CONFIGURED route's model (GEMINI_MODEL when the
 *      Gemini key is present, then GROQ_MODEL). That is the request that will
 *      really go out first.
 *   3. Otherwise the endpoint default the adapter has always used.
 *
 * `env` is a parameter so the rule can be tested without touching the process.
 */
export type RouteModel = { model: string };

export function configuredModel(
  env: NodeJS.ProcessEnv,
  routes: RouteModel[],
  fallback: string,
): string {
  const explicit = (env.LLM_MODEL ?? "").trim();
  if (explicit) return explicit;
  const first = routes[0]?.model;
  if (first) return first;
  return fallback;
}
