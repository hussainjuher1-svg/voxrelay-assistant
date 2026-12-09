import Chat from "@/components/chat";
import { allTopics } from "@/server/assistant/topics/registry";
import { allLanguages } from "@/server/assistant/dialog/languages";
import { getLLMProvider } from "@/server/assistant/providers";
import type { HeroFacts } from "@/components/chat/hero";

/**
 * R0: a per-request nonce can only be injected into server-rendered HTML, so
 * this page opts out of static prerendering. The CSP is nonce-based
 * (src/middleware.ts) and a static shell would ship scripts without one.
 */
export const dynamic = "force-dynamic";

/**
 * UI-3: the hero's suggestion cards come from the topic registry, which is a
 * YAML file read with node:fs — server only. Rather than ship the whole
 * registry (or a fetch the hero would have to wait for), the server flattens it
 * to exactly the five fields a card needs and passes them as props. The hero
 * therefore renders complete in the first paint, which is the entire point of a
 * welcome screen.
 *
 * A registry that fails to load is not fatal here: the hero falls back to its
 * four static entry points and the app still works.
 */
function heroTopics() {
  try {
    return allTopics().map((t) => ({
      id: t.id,
      label: t.label,
      status: t.status,
      groupLabel: t.groupLabel,
    }));
  } catch {
    return [];
  }
}

/**
 * UI-3: the two facts the hero prints under the value line.
 *
 * Both are DERIVED, which is the point. "74 Languages" is the length of
 * data/languages.yaml and "Deterministic engine" is read off the provider that
 * actually answers — so a deployment with LLM_PROVIDER=openai-compatible says
 * "LLM engine", and adding a language to the YAML changes the number with no
 * copy edit. A hard-coded claim on the front door is the first thing to go stale.
 *
 * If either lookup throws, the strip is omitted rather than guessed.
 */
function heroFacts(): HeroFacts | null {
  try {
    const all = allLanguages();
    const confirmed = all.filter((l) => l.status === "supported").length;
    const provider = getLLMProvider();
    const deterministic = provider.name.toLowerCase().includes("rules");
    return {
      languages: all.length,
      confirmed,
      engine: deterministic ? "Deterministic engine" : "LLM engine",
    };
  } catch {
    return null;
  }
}

export default function HomePage() {
  return <Chat topics={heroTopics()} facts={heroFacts()} />;
}
