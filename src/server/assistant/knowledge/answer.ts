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
import { tokenizeText } from "./tokenize";
import { getKnowledge } from "./loader";
import { editDistance } from "../rules/fuzzy";

export type KnowledgeAnswer = {
  text: string;
  debug: {
    entryId: string | null;
    fileTitle: string | null;
    tier: RetrievalHit["tier"];
    score: number;
    /** R3: share of the question's content words the served entry covers */
    overlap: number;
    /** R3: matched and total content words behind `overlap` */
    matchedTerms: number;
    contentTerms: number;
    alternatives: string[];
    /** Phase 3E (F.2): which two entries a contrast came from */
    distinction?: string;
  };
};

const QUESTION_START =
  /^\s*(what|how|when|where|why|which|who|whose|is|are|was|were|do|does|did|can|could|should|would|will|may|might|does|which|explain|define|tell)\b/i;

/** Does this message look like a question worth routing to the KB? */
import {
  loadQuoted,
  matchQuoted,
  quoteReply,
  repairTerm,
} from "./imported";

export function isQuestionLike(text: string): boolean {
  const t = text.trim();
  if (t.endsWith("?")) return true;
  if (QUESTION_START.test(t)) return true;
  if (/\bhow to\b/i.test(t)) return true;
  return false;
}

const NO_INFO =
  "I don't have that information. If you'd like, use the Talk to a human button and I'll raise a ticket for the team.";

/** Phase 3E (F.1): better than a shrug when the term itself is unknown. */
const WHICH_TERM =
  "I don't have an entry for that term yet. Which term do you mean — for example \"interpreting\", \"cancellation\" or \"price\"? I can also book an interpreter, or use Talk to a human for the team.";

/** "what is illness" is a definition question; "do you offer tours" is not. */
function isDefinitionShape(query: string): boolean {
  return /^\s*(?:what|which)\s+(?:is|are|does|do)\b|\bdefine\b|\bmeaning\b|\bwhat does\b/i.test(
    query,
  );
}

/** Low hit -> the right kind of abstain. */
function abstainText(query: string, words: number): string {
  if (words > 0 && isDefinitionShape(query)) return WHICH_TERM;
  return NO_INFO;
}

/** Below this share of the query's content words, an answer is a guess. */
export const MIN_OVERLAP = 0.5;

/**
 * R3: is this hit covered well enough to be served?
 *
 * Half the question, as the brief says — plus one rule that came out of
 * measurement: a two-word question ("heart attack", "informed consent",
 * "sign vs symptom") is not half-answered by one shared word. Exactly 0.5 with
 * a single match out of several produced 900 rows of boilerplate on topics the
 * knowledge base knows nothing about, because "attack" alone matched nothing
 * and "heart" fuzzy-matched "heard". One word is enough only when the question
 * is one word.
 */
export function coverageSufficient(hit: {
  overlap: number;
  matchedTerms: number;
  contentTerms: number;
}): boolean {
  if (hit.contentTerms <= 1) return hit.overlap >= MIN_OVERLAP;
  return hit.overlap >= MIN_OVERLAP && hit.matchedTerms >= 2;
}
/** …unless the score is very high (a near-exact phrase match). */
export const VERY_HIGH_SCORE = 0.9;

/** Did the query contain content words that the knowledge base cannot resolve? */
function hasUnresolvedWords(query: string, hit: RetrievalHit): boolean {
  const words = tokenizeText(query);
  return words.length > 0 && hit.overlap < MIN_OVERLAP;
}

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
    overlap: hit.overlap,
    matchedTerms: hit.matchedTerms,
    contentTerms: hit.contentTerms,
    alternatives: hit.alternatives.map((a) => a.entryId),
  };

  if (hit.tier === "low" || !hit.top) {
    if (!isQuestionLike(query)) return null;
    return { text: abstainText(query, tokenizeText(query).length), debug };
  }

  /* Phase 3E (F.1) / R3: an entry that covers less than half of what was asked
   * is not an answer. There is no "very high score" escape any more: a high
   * BM25 score with no coverage is exactly the boilerplate trap — "give me a
   * short, patient-friendly explanation of hypertension" scored 0.93 against
   * the Services entry that shares only the word "session". The brief is
   * explicit: abstain unless the entry covers at least half the question. */
  if (!coverageSufficient(hit)) {
    if (!isQuestionLike(query)) return null;
    return { text: abstainText(query, tokenizeText(query).length), debug };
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

/* ------------------------------------------------------------------ */
/* Phase 3E (F.2): "what is the difference between X and Y"            */
/* ------------------------------------------------------------------ */

const DIFFERENCE_CUE =
  /\b(?:difference|differences|differnce|differnt|diffrent|different|distinction|compare|comparison)\b/i;
const VS_CUE = /\b(?:vs\.?|versus|or|and|from)\b/i;

/** Do the two sides of a "difference between X and Y" question. */
export function distinctionTerms(query: string): [string, string] | null {
  const text = String(query ?? "").trim();
  if (!text) return null;
  if (!DIFFERENCE_CUE.test(text) && !/\bvs\.?\b|\bversus\b/i.test(text)) return null;

  // "difference between X and Y" / "how is X different from Y" / "X vs Y"
  let m = text.match(
    /\bbetween\s+(.+?)\s+(?:and|or|vs\.?|versus|from)\s+(.+?)\s*[.?!]*$/i,
  );
  if (!m) {
    m = text.match(
      /\b(?:how\s+is|how\s+are|what'?s)\s+(.+?)\s+(?:different|diffrent|distinct)\s+(?:from|to|than)\s+(.+?)\s*[.?!]*$/i,
    );
  }
  if (!m) {
    m = text.match(
      /^(.+?)\s+(?:vs\.?|versus)\s+(.+?)\s*[.?!]*$/i,
    );
  }
  if (!m) return null;
  const clean = (t: string) =>
    t
      // "what is X" / "define X" / "the meaning of X" are a delivery
      // wrapper, not part of the term
      .replace(/^(?:what(?:'s| is| are)|tell me about|define|explain)\s+/i, "")
      .replace(/^(?:the\s+)?(?:meaning|definition)\s+of\s+/i, "")
      .replace(/^(?:the|a|an)\s+/i, "")
      .replace(/[.?!,;:]+$/g, "")
      .replace(/^["'“”]|["'“”]$/g, "")
      .trim();
  const a = clean(m[1] ?? "");
  const b = clean(m[2] ?? "");
  if (!a || !b || a.length > 40 || b.length > 40) return null;
  if (a.split(/\s+/).length > 4 || b.split(/\s+/).length > 4) return null;
  if (!VS_CUE.test(text) && !text.includes("between")) return null;
  return [a, b];
}

/** Does this term reach a real entry at all? */
function resolveSide(term: string): boolean {
  const hit = retrieve(term, null);
  return Boolean(hit.top) && hit.tier !== "low" && hit.overlap > 0;
}

/**
 * Closest word in the knowledge base to a misspelled term (one or two edits,
 * same first letter, length >= 5). Used only to rescue the two sides of a
 * "difference between X and Y" question — never to invent an answer.
 */
function nearestKnowledgeWord(term: string): string | null {
  const lower = term.toLowerCase().trim();
  if (lower.length < 5) return null;
  const words = new Set<string>();
  for (const e of getKnowledge().entries) {
    for (const w of `${e.title} ${e.keywords.join(" ")}`.toLowerCase().split(/[^a-z]+/)) {
      if (w.length >= 5) words.add(w);
    }
  }
  let best: { word: string; d: number } | null = null;
  for (const w of words) {
    if (w[0] !== lower[0]) continue;
    const d = editDistance(lower, w);
    if (d <= (lower.length >= 8 ? 2 : 1) && (!best || d < best.d)) {
      best = { word: w, d };
    }
  }
  return best?.word ?? null;
}

/** First sentence of an entry's answer, case-normalised for inline use. */
function gist(answer: string): string {
  const first = (answer.match(/^[^.!?\n]*[.!?]/)?.[0] ?? answer).trim();
  return first.replace(/\s+/g, " ");
}

/**
 * Compose a two-line contrast from the two entries we already have. Returns
 * null unless BOTH sides resolve to a real entry — a half-answer here would
 * invent a definition.
 */
export function distinctionReply(
  query: string,
  opts?: { excludeFileIds?: Set<string> },
): KnowledgeAnswer | null {
  const terms = distinctionTerms(query);
  if (!terms) return null;
  const [first, second] = terms;
  // the "X compared with Y" entry itself must not be one of the two sides
  const contrastIds = new Set(
    getKnowledge()
      .entries.filter((e) => /compared with|difference between|\bvs\b/i.test(e.title))
      .map((e) => e.id),
  );
  /* If the knowledge base already has an entry that contrasts exactly these
   * two terms, use it — that is the authored, reviewed wording. */
  const authored = getKnowledge().entries.find((e) => {
    const title = e.title.toLowerCase();
    if (!/compared with|difference|versus| vs /i.test(e.title)) return false;
    const a = first.toLowerCase().slice(0, 4);
    const b = second.toLowerCase().slice(0, 4);
    const a2 = (nearestKnowledgeWord(first) ?? first).toLowerCase().slice(0, 4);
    const b2 = (nearestKnowledgeWord(second) ?? second).toLowerCase().slice(0, 4);
    return (
      (title.includes(a) || title.includes(a2)) &&
      (title.includes(b) || title.includes(b2))
    );
  });
  if (authored) {
    const text = authored.answer.startsWith("[TODO")
      ? null
      : `${authored.answer}\n\nSource: ${authored.fileTitle}`;
    if (text) {
      return {
        text,
        debug: {
          entryId: authored.id,
          fileTitle: authored.fileTitle,
          tier: "high",
          score: 1,
          overlap: 1,
          matchedTerms: 1,
          contentTerms: 1,
          alternatives: [],
          distinction: authored.title,
        },
      };
    }
  }

  const pass = { ...(opts ?? {}), excludeEntryIds: contrastIds };
  /* A typo on one or both sides must not turn into a two-entry dump:
   * "interpretaion vs translation" is still the interpretation question. */
  const fixSide = (term: string): string => {
    if (resolveSide(term)) return term;
    return nearestKnowledgeWord(term) ?? term;
  };
  const aTerm = fixSide(first);
  const bTerm = fixSide(second);
  const a = retrieve(aTerm, null, pass);
  const b = retrieve(bTerm, null, pass);
  if (!a.top || !b.top) return null;
  if (a.top.entryId === b.top.entryId) return null;
  if (a.overlap === 0 || b.overlap === 0) return null;
  if (a.tier === "low" || b.tier === "low") return null;

  const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);
  const lineA = `${cap(aTerm)}: ${gist(a.top.answer)}`;
  const lineB = `${cap(bTerm)}: ${gist(b.top.answer)}`;
  const sources = Array.from(
    new Set([a.top.fileTitle, b.top.fileTitle]),
  ).join("; ");
  return {
    text: `${lineA}\n${lineB}\n\nSource: ${sources}`,
    debug: {
      entryId: a.top.entryId,
      fileTitle: a.top.fileTitle,
      tier: "high",
      score: Math.max(a.score, b.score),
      overlap: Math.max(a.overlap, b.overlap),
      matchedTerms: Math.max(a.matchedTerms, b.matchedTerms),
      contentTerms: Math.max(a.contentTerms, b.contentTerms),
      alternatives: [b.top.entryId],
      distinction: `${a.top.title} vs ${b.top.title}`,
    },
  };
}

/** Convenience: retrieve + build in one step (used by the provider). */
export function knowledgeReply(
  query: string,
  previousUserText?: string | null,
  opts?: { excludeFileIds?: Set<string>; coverageText?: string },
): KnowledgeAnswer | null {
  // Phase 3E (F.2): a difference question is answered from both entries
  const contrast = distinctionReply(query, opts);
  if (contrast) return contrast;
  const approved = buildKnowledgeReply(retrieve(query, previousUserText, opts), query);
  /* R7 B5 — precedence: an expert-approved entry wins; a source_quoted entry is
   * used only when the approved material does not answer. The quoted text is
   * served verbatim with its label and link, and a repaired spelling is echoed
   * so the person can see what was matched. */
  if (approved && !isAbstain(approved.text)) return approved;
  const quoted = quotedAnswer(query);
  if (quoted) return quoted;
  return approved;
}

/** The abstain sentences the ladder produces: not an answer, a stand-in. */
function isAbstain(text: string): boolean {
  return /^(?:I don't have|I don't know|Nothing in the approved material)/i.test(text.trim());
}

/**
 * R7 B — level 2: the source's own words, labelled and linked.
 * Returns null when nothing imported matches, so the caller can abstain.
 */
export function quotedAnswer(query: string): KnowledgeAnswer | null {
  const index = loadQuoted();
  if (index.entries.length === 0) return null;
  const direct = matchQuoted(query, index);
  if (direct) {
    return {
      text: quoteReply(direct),
      debug: quotedDebug(direct, null),
    };
  }
  /* typo repair: confident single match → answer, and say what was matched */
  const repair = repairTerm(query, index);
  if (repair.term) {
    const entry = index.entries.find((e) => e.term.toLowerCase() === repair.term!.toLowerCase());
    if (entry) {
      return {
        text: quoteReply(entry, { repairedFrom: repair.typed }),
        debug: quotedDebug(entry, repair.typed),
      };
    }
  }
  return null;
}

function quotedDebug(
  entry: { id: string; source: string; term: string; sourceUrl: string; needsReview: boolean },
  repairedFrom: string | null,
): KnowledgeAnswer["debug"] & { quoted?: Record<string, unknown> } {
  return {
    entryId: entry.id,
    fileTitle: entry.source,
    tier: "high",
    score: 1,
    overlap: 1,
    matchedTerms: 1,
    contentTerms: 1,
    alternatives: [],
    ...(repairedFrom ? { repairedFrom } : {}),
    quoted: {
      level: "source_quoted",
      source: entry.source,
      url: entry.sourceUrl,
      needsReview: entry.needsReview,
      term: entry.term,
    },
  } as KnowledgeAnswer["debug"];
}
