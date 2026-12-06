/**
 * Knowledge answer building + intent routing (Phase 2, tasks 4/6).
 *
 * Routing: only `unknown` intent messages reach retrieval — greetings,
 * small talk, thanks, and every other classified intent never do.
 *
 * Tiers:
 *   high   -> answer + "Source: <title>"
 *   medium -> answer + "Source: <title>" + "Is that what you meant?"
 *   low    -> question-like: "I don't have that information" + human offer;
 *             otherwise null (caller falls back to the intent reply).
 */
import { retrieve, type RetrievalHit } from "./retriever";

export type KnowledgeAnswer = {
  text: string;
  debug: {
    entryId: string | null;
    fileTitle: string | null;
    tier: RetrievalHit["tier"];
    score: number;
    alternatives: string[];
  };
};

const QUESTION_START =
  /^\s*(what|how|when|where|why|which|who|whose|is|are|was|were|do|does|did|can|could|should|would|will|may|might|does|which|explain|define|tell)\b/i;

/** Does this message look like a question worth routing to the KB? */
export function isQuestionLike(text: string): boolean {
  const t = text.trim();
  if (t.endsWith("?")) return true;
  if (QUESTION_START.test(t)) return true;
  if (/\bhow to\b/i.test(t)) return true;
  return false;
}

const NO_INFO =
  "I don't have that information. If you'd like, use the Talk to a human button and I'll raise a ticket for the team.";

/**
 * Turn a retrieval hit into reply text (exported for threshold tests).
 * Returns null when retrieval should not answer — low score and not
 * question-like — and the caller uses the intent reply instead.
 */
export function buildKnowledgeReply(
  hit: RetrievalHit,
  query: string,
): KnowledgeAnswer | null {
  const debug = {
    entryId: hit.top?.entryId ?? null,
    fileTitle: hit.top?.fileTitle ?? null,
    tier: hit.tier,
    score: hit.score,
    alternatives: hit.alternatives.map((a) => a.entryId),
  };

  if (hit.tier === "low" || !hit.top) {
    if (!isQuestionLike(query)) return null;
    return { text: NO_INFO, debug };
  }

  const answer = hit.top.answer;
  // An answer that is only a TODO marker is not an answer.
  if (answer.startsWith("[TODO")) {
    if (!isQuestionLike(query)) return null;
    return { text: NO_INFO, debug };
  }

  const source = `Source: ${hit.top.fileTitle}`;
  if (hit.tier === "high") {
    return { text: `${answer}\n\n${source}`, debug };
  }
  return { text: `${answer}\n\n${source}\n\nIs that what you meant?`, debug };
}

/** Convenience: retrieve + build in one step (used by the provider). */
export function knowledgeReply(
  query: string,
  previousUserText?: string | null,
  opts?: { excludeFileIds?: Set<string> },
): KnowledgeAnswer | null {
  return buildKnowledgeReply(retrieve(query, previousUserText, opts), query);
}
