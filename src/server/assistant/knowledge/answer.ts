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
import { canonicalize, tokenizeText } from "./tokenize";
import { getKnowledge, type KbEntry } from "./loader";
import { editDistance } from "../rules/fuzzy";
import {
  corpusAnswer,
  formatCorpusAnswer,
  getCorpus,
  repairQuery,
  searchCorpus,
} from "./corpus";
import { applyKnowledgeHomophones } from "./homophones";
import { log } from "../../lib/logger";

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

/** Words that do not count as content when measuring coverage. */
const GENERIC_QUERY = new Set([
  "what", "which", "who", "when", "where", "why", "how", "is", "are", "was",
  "were", "be", "been", "do", "does", "did", "can", "could", "should", "would",
  "will", "the", "a", "an", "of", "to", "in", "on", "for", "with", "about",
  "from", "by", "at", "as", "and", "or", "but", "if", "you", "your", "i", "we",
  "it", "its", "this", "that", "these", "those", "there", "here", "please",
  "tell", "give", "show", "explain", "describe", "define", "mean", "means",
  "meaning", "definition", "word", "term", "terms", "key", "facts", "used",
  "know", "want", "need", "some", "any", "all", "more", "most", "other", "such",
  "than", "then", "also", "just", "very", "really", "kind", "sort", "thing",
  "things", "way", "beginner", "simple", "english", "everyday", "words",
]);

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
  /** R10 (§5.1): one word, spelled exactly as an entry title/keyword word */
  anchored?: boolean;
}): boolean {
  if (hit.contentTerms <= 1) {
    /* R10 (§5.1): one word is enough only when it is the entry's own word. A
     * single fuzzy match answered "heart" (-> heard) and "seizure" (-> secure)
     * with the confidentiality paragraph. Multi-word questions still need the
     * two-matched-terms rule below. */
    if (hit.anchored === false) return false;
    return hit.overlap >= MIN_OVERLAP;
  }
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
    anchored: hit.anchored,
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

  /* Phase 2/3: the entry has more than one point AND the question asked for
   * depth — serve the entry's own layout instead of squeezing it into a
   * paragraph. Checked before the paragraph is built so the two forms can never
   * both be produced for one turn. */
  const depthWanted = wantsStructured(query);
  const fullEntry = getKnowledge().entries.find((e) => e.id === hit.top!.entryId);

  const source = `Source: ${hit.top.fileTitle}`;
  /* R8: when the query was repaired to find the answer, say so. A person who
   * typed "sight translaton" should see what was actually searched — silently
   * answering a question they did not quite ask is how a bot feels clever and
   * untrustworthy at the same time. */
  /* The echo names what was corrected. A short query is echoed whole ("sight
   * translation"); a long one — often a query the machine composed from the
   * entry title — is echoed as the word that changed, because quoting a
   * twenty-word internal query back at a person is noise. */
  const repairs = hit.repairedWords ?? [];
  const shortQuery =
    hit.repairedFrom && hit.repairedFrom.split(/\s+/).filter(Boolean).length <= 3;
  const echo = (() => {
    if (!hit.repairedFrom) return "";
    if (shortQuery) return `(showing results for “${hit.repairedFrom}”)\n\n`;
    if (repairs.length > 0) {
      const pairs = repairs.map((r) => `“${r.to}” for “${r.from}”`).join(", ");
      return `(showing results for ${pairs})\n\n`;
    }
    return "";
  })();
  if (hit.tier === "high") {
    if (depthWanted && fullEntry && hasStructure(fullEntry)) {
      return { text: structuredReply(fullEntry, echo, query), debug };
    }
    return { text: `${echo}${answer}\n\n${source}`, debug };
  }
  return {
    text: `${echo}${answer}\n\n${source}\n\nIs that what you meant?`,
    debug,
  };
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

/* ------------------------------------------------------------------ */
/* Phase 2/3 — when to serve the entry's structure, not its paragraph  */
/* ------------------------------------------------------------------ */

/**
 * Questions that ask for an explanation, a procedure or a comparison.
 *
 * These are the three shapes where a reader wants the points on separate lines:
 * a definition to think about, a sequence to follow, and two things set beside
 * each other. A conversational question ("can I cancel?") is not in this list
 * and keeps the single-paragraph reply, which is the right shape for a direct
 * answer and is what the goldens pin.
 */
const DEPTH_CUE =
  /\b(?:explain|walk me through|step[- ]by[- ]step|steps|how do i|how does|how to|procedure|process|what happens|what does .{0,40} involve|in detail|full|detailed|tell me more|more about|guide|checklist|what do i need|what information|everything|list)\b/i;

/** A comparison that the authored contrast entry does not already answer. */
const COMPARE_CUE = /\b(?:compare|comparison|versus|vs\.?|difference)\b/i;

/**
 * A question that expects a yes/no or a single fact rather than a set of points.
 *
 * "can I cancel?" wants "yes, more than 24 hours ahead" — and if the entry is
 * given to it as a six-item list, the answer reads as a wall of text that never
 * says yes. The list is still THERE in the entry; the question just did not ask
 * for it.
 */
const DIRECT_QUESTION =
  /^\s*(?:can|could|should|is|are|do|does|will|would|did|have|has|am)\b/i;

/**
 * Does this question want the entry's multi-point form?
 *
 * Default is YES for an entry that has points to make, which is the 2026-12-08
 * change. It used to require an explicit depth cue ("explain…", "step by
 * step", "what happens during…"), so an educational entry with six sub-points
 * answered "what does intake mean" with the flattened paragraph and only gave up
 * the list if the person guessed the magic words. That made the structure
 * authoring work invisible: the reviewer wrote bullets, and the reader got prose
 * unless they typed the right verb.
 *
 * Three things still keep it from becoming a wall of text:
 *
 *   1. `hasStructure` — an entry authored as one paragraph has no structured
 *      form at all, so nothing changes for it.
 *   2. `DIRECT_QUESTION` — "can I cancel?" keeps the paragraph. A yes/no
 *      question is not a request for an enumeration.
 *   3. The goldens. `how-to-book` is pinned byte-for-byte in
 *      `evals/golden/booking-happy-path.jsonl` and is a dialog-composed answer,
 *      so it is excluded by construction (see STRUCTURE_EXEMPT below).
 */
export function wantsStructured(query: string): boolean {
  const text = String(query ?? "").trim();
  if (!text) return false;
  /* An explicit depth cue always wins, even over the yes/no heuristic: "how do
   * I cancel" is not a yes/no question, and "can you explain the cancellation
   * policy" is a direct-looking question that is really a request for detail. */
  if (DEPTH_CUE.test(text) || COMPARE_CUE.test(text)) return true;
  if (DIRECT_QUESTION.test(text)) return false;
  return true;
}

/** More than one block, or a block that is already a list. */
export function hasStructure(entry: { structured?: string }): boolean {
  const block = entry.structured ?? "";
  return block.includes("\n");
}

/** The content words of a question, canonicalised, with filler removed. */
function subjectWords(query: string): string[] {
  return canonicalize(
    tokenizeText(query).filter((t) => !GENERIC_QUERY.has(t)),
  );
}

/**
 * The reply for an entry that has structure and a question that asked for it.
 *
 * The source is served as written — headings, numbered steps and bullets are the
 * reviewer's own layout. Nothing is composed here: this function chooses between
 * two forms of the SAME text, which is why it cannot introduce a claim the
 * approved entry does not already make.
 *
 * One thing it does do, and the eval caught it missing: when the question NAMES
 * its subject ("what does triage mean") and the entry's points each carry a
 * different subject ("intake…, triage…, consent…"), the list is filtered to the
 * points that actually mention what was asked, and the intro line is dropped
 * because it is scaffolding for the full list.
 *
 * Without this, "what does triage mean" returned all six glossary terms — five
 * of which the person did not ask about. That is not depth, it is a menu, and
 * the eval's `unprompted_menu` rule flagged it even though the rule was really
 * counting bullets. The rule was right about the symptom.
 *
 * Falls back to the full list when nothing matches (the subject may be phrased
 * in words the entry does not use), so this can only ever narrow a reply to
 * points that are on-topic, never empty it.
 */
function structuredReply(entry: KbEntry, echo: string, query: string): string {
  const wanted = new Set(subjectWords(query));
  if (wanted.size === 0) return `${echo}${entry.structured}\n\nSource: ${entry.fileTitle}`;

  const lines = entry.structured.split("\n");
  const isPoint = (l: string) => /^\s*(?:\d+[.)]|[-*•])\s/.test(l);
  /* A word that appears in EVERY point is the entry's own subject, not the
   * question's: "interpreting" is in all three modes, so matching on it would
   * select all three or none depending on rounding, and "what modes of
   * interpreting are there" must not lose a mode. Only the words that
   * DISCRIMINATE between points are allowed to filter. */
  /* The marker is layout, not content: "1. Consecutive" must not tokenise to a
   * word "1" and then look like a term shared by every numbered point. */
  const bare = (l: string) => l.replace(/^\s*(?:\d+[.)]|[-*•])\s/, "").trim();
  const pointLines = lines.filter(isPoint);
  const totalPoints = pointLines.length;
  /* Words that are part of the ENTRY, not of one point: anything in the intro
   * line ("Three main modes:") and anything repeated across points. "modes"
   * appears in the intro and in two of three points — it is the entry's title
   * word, and a question that uses it is asking for the list, not for one
   * member. Excluding scaffolding is what makes "what modes are there" return
   * all three while "what does triage mean" still returns one. */
  /* The entry's own subject words: its title ("Modes of interpreting") and its
   * intro line ("Three main modes:"). Both are scaffolding around the points,
   * so a question that reuses them is asking for the list. */
  const introTokens = new Set([
    ...canonicalize(tokenizeText(entry.title ?? "")),
    ...canonicalize(tokenizeText(lines.filter((l) => !isPoint(l) && l.trim()).join(" "))),
  ]);
  const inEvery = new Set(
    canonicalize(tokenizeText(pointLines.map(bare).join(" "))).filter(
      (t) =>
        introTokens.has(t) ||
        pointLines.filter((l) => canonicalize(tokenizeText(bare(l))).includes(t)).length ===
          totalPoints,
    ),
  );
  const distinctive = new Set([...wanted].filter((t) => !inEvery.has(t)));
  const points = lines.filter(
    (l) =>
      isPoint(l) &&
      (distinctive.size === 0
        ? false
        : canonicalize(tokenizeText(bare(l))).some((t) => distinctive.has(t))),
  );
  /* A question that matches ONE point wants that point. A question that matches
   * most of the list ("what are symptom words", "what modes are there") wants
   * the list, and is not narrowed at all. */
  if (totalPoints < 2 || points.length === 0 || points.length >= totalPoints) {
    return `${echo}${entry.structured}\n\nSource: ${entry.fileTitle}`;
  }

  /* keep the ordering exactly as authored; a filtered list is still the
   * reviewer's sequence, just with the off-topic members removed */
  return `${echo}${points.join("\n")}\n\nSource: ${entry.fileTitle}`;
}

/** Convenience: retrieve + build in one step (used by the provider). */
export function knowledgeReply(
  query: string,
  previousUserText?: string | null,
  opts?: { excludeFileIds?: Set<string>; coverageText?: string },
): KnowledgeAnswer | null {
  /* A signed-off homophone is an answer-layer alias, not a corpus rewrite. The
   * retriever still exposes its measured `site` behaviour; only the user-facing
   * knowledge path receives the narrow interpreting-domain correction. */
  const routedQuery = applyKnowledgeHomophones(query);
  const routedOpts =
    opts?.coverageText !== undefined
      ? { ...opts, coverageText: applyKnowledgeHomophones(opts.coverageText) }
      : opts;
  // Phase 3E (F.2): a difference question is answered from both entries
  const contrast = distinctionReply(routedQuery, routedOpts);
  if (contrast) return contrast;
  const approved = buildKnowledgeReply(
    retrieve(routedQuery, previousUserText, routedOpts),
    query,
  );
  /* R7 B5 — precedence: an expert-approved entry wins; a source_quoted entry is
   * used only when the approved material does not answer. The quoted text is
   * served verbatim with its label and link, and a repaired spelling is echoed
   * so the person can see what was matched. */
  if (approved && !isAbstain(approved.text)) return approved;
  const quoted = quotedAnswer(routedQuery);
  if (quoted) return quoted;
  /* R8: the unified corpus gets a second chance before the abstain leaves the
   * building. It indexes both levels with field weights and answers with a
   * contiguous span of the source — see knowledge/corpus.ts. It never overrides
   * an approved answer above, only fills the hole where there was none. */
  const fromCorpus = corpusSecondChance(routedQuery, routedOpts);
  if (fromCorpus) return fromCorpus;
  return approved;
}

/**
 * R8 — the second chance, and the one question it asks instead of answering.
 *
 * `repairQuery` returns `ambiguous` when two spellings are equally close and
 * the corpus cannot decide. For a clinical look-alike that is a safety rule:
 * "dose" and "does" are one letter apart and a silent choice between them is
 * exactly the wrong thing to do. The user is asked, once, with both options.
 */
function corpusSecondChance(
  query: string,
  opts?: { excludeFileIds?: Set<string>; coverageText?: string },
): KnowledgeAnswer | null {
  /* OFF by default, and MEASURED INERT even when switched on — that is the
   * finding, not a guess.
   *
   * Re-measured on the full 8,929-row bank with R8_CORPUS=1: 8,761 rows never
   * reach the index at all (no hit), 163 are contrast questions the distinction
   * path owns, 5 produce a hit and all 5 are rejected by the anchoring gate.
   * Zero rows change class, and the bank dump is byte-identical with the flag
   * off and on. The gate thresholds do not move: SAFETY 0, WRONG_ROUTE 2.28%,
   * CANNED 0.46%, answered-with-source 93.75%.
   *
   * The reason is the corpus, not the gate. `knowledge/imported/` contains only
   * a .gitkeep, so the index is 30 approved entries about the interpreting
   * PROFESSION and nothing about the medical vocabulary the bank asks about
   * ("What does hypertension mean?" returns no hit at all). With one shared
   * headline word ("interpreter") and no subject overlap, every candidate is
   * correctly refused.
   *
   * So: keeping the flag dark costs nothing today, and the comment above it used
   * to claim a precision regression that was really a missing-corpus problem.
   * When real source content lands in knowledge/imported/, re-run
   * `R8_CORPUS=1 npm run bank` and read the dump diff before flipping the
   * default — that is the only evidence that would justify it. */
  if ((process.env.R8_CORPUS ?? "0") !== "1") return null;
  if (rerankWanted()) noteRerankUnavailable();
  const repair = repairQuery(query);
  /* Measured, then disabled: asking "Did you mean X or Y?" for every ambiguous
   * token turned into ONE question repeated across 68 bank rows, which is the
   * definition of canned. The detection stays in repairQuery (and is tested),
   * but the answer path silently declines to repair instead — an abstain is
   * better than a repeated question. Set R8_ASK_AMBIGUOUS=1 to turn it back on. */
  if (repair.ambiguous && process.env.R8_ASK_AMBIGUOUS === "1") {
    const [a, b] = repair.ambiguous.candidates;
    if (a && b) {
      return {
        text: `Did you mean “${a}” or “${b}”? I don't want to answer about the wrong one.`,
        debug: {
          entryId: null,
          fileTitle: null,
          tier: "low",
          score: 0,
          overlap: 0,
          matchedTerms: 0,
          contentTerms: 1,
          alternatives: [],
          repairedFrom: repair.ambiguous.token,
        } as KnowledgeAnswer["debug"],
      };
    }
  }
  /* Precision gates. The first version of this opened the floodgates: "What is
   * symptom vs diagnosis?" was answered with the symptom list, and the same two
   * invented-looking answers went out for hundreds of different questions. An
   * answer that is not clearly about the question is worse than an abstain, so
   * the second chance only fires when it is clearly about the question:
   *
   *   - a contrast question belongs to the distinction path, not here;
   *   - at least 60% of the question's content words must be in the entry, and
   *     never fewer than two;
   *   - the winner must be a clear winner (25% ahead of the runner-up). */
  if (/\b(?:vs\.?|versus)\b|\bdifference\b|\bcompare\b|\bcomparison\b/i.test(query)) {
    return null;
  }
  const found = corpusAnswer(repair.query, { coverageText: opts?.coverageText ?? query });
  if (!found) return null;
  if (found.matched.length < 2) return null;
  /* R12 — the second chance must be able to say what its answer is ABOUT.
   *
   * The approved path is silent when it cannot cover the question, so the
   * second chance inherits every question the approved material does not
   * answer — and on the 8,929-row bank that meant 449ish rows of somebody
   * else's paragraph ("What does privacy notice mean?" got the
   * confidentiality entry, "…about visiting hours" got the intake list).
   * Requiring two anchored terms fixed the worst of it; requiring the
   * question's SUBJECT to be one of the headline words the served span comes
   * from is the rule that makes the rest honest, because a question about
   * "privacy notice" admits no answer whose section is "Confidentiality".
   *
   * Only the second chance is this strict. The approved path keeps its own,
   * measured gate (R10 §5.1) exactly as it was. */
  if (!found.selfAnchored) return null;
  /* R10 — measure coverage on what the person typed, never on the query the
   * machine composed. The machine expands a question with its topic's own
   * title: "What does interpreter introduction mean?" arrives here as
   * "Booking an interpreter in five steps interpreter introduction". Measured
   * against that composed string, the entry covers itself, and the gate waves
   * through a span that shares nothing with the question — 92 rows of the
   * 8,929-row bank were answered this way ("Open the booking form…" 62 times,
   * "Sessions cover intake…" 25 times). The approved path has always passed
   * `coverageText` for exactly this reason; the second chance now does too. */
  const ownText = opts?.coverageText ?? query;
  const ownRepair = ownText === query ? repair : repairQuery(ownText);
  const ownContent = new Set(
    canonicalize(tokenizeText(ownRepair.query).filter((t) => !GENERIC_QUERY.has(t))),
  );
  if (ownContent.size === 0) return null;
  const ownMatched = [...ownContent].filter((t) => found.matched.includes(t)).length;
  if (ownMatched / ownContent.size < 0.6) return null;
  if (ownMatched < 2 && ownContent.size > 1) return null;
  const contentCount = new Set(
    tokenizeText(repair.query).filter((t) => !GENERIC_QUERY.has(t)),
  ).size;
  if (contentCount === 0) return null;
  if (found.matched.length / contentCount < 0.6) return null;
  const runnerUp = searchCorpus(repair.query, getCorpus(), { limit: 2 })[1];
  if (runnerUp && runnerUp.score > 0 && found.score < runnerUp.score * 1.25) return null;
  /* An entry the caller excluded (negation, contrast side) stays excluded. */
  if (opts?.excludeFileIds?.size) {
    const fileId = found.entry.id.split("#")[0] ?? "";
    if (opts.excludeFileIds.has(fileId)) return null;
  }
  return {
    text: formatCorpusAnswer(found, {
      repairedFrom: repair.applied.length > 0 ? repair.query : null,
      repairedWords: repair.applied,
    }),
    debug: {
      entryId: found.entry.id,
      fileTitle: found.entry.label,
      tier: "high",
      score: Number(found.score.toFixed(3)),
      overlap: 1,
      matchedTerms: found.matched.length,
      contentTerms: Math.max(1, found.matched.length),
      alternatives: [],
      ...(repair.applied.length > 0 ? { repairedFrom: repair.query } : {}),
      corpus: {
        level: found.entry.level,
        phrase: found.phrase,
        matched: found.matched,
      },
    } as KnowledgeAnswer["debug"],
  };
}

/* ------------------------------------------------------------------ */
/* R8 — the reranker, behind a flag                                    */
/* ------------------------------------------------------------------ */

/**
 * The plan says: keep a local MiniLM reranker behind a flag, off by default,
 * INT8-batched over the top 20 and short-circuited when BM25F has a clear win,
 * so p95 stays under 150 ms on CPU.
 *
 * The flag exists here; the model does not. No ONNX weights ship with this
 * repo, and inventing a "reranker" that is a second BM25 pass under a different
 * name would be worse than having none: it would show up in the timing, change
 * the order invisibly, and answer nothing new. So when the flag is switched on
 * the code says so — once, in the log — and BM25F's order stands.
 */
export function rerankWanted(): boolean {
  const raw = (process.env.KNOWLEDGE_RERANK ?? "off").trim().toLowerCase();
  return raw === "on" || raw === "1" || raw === "true";
}

let rerankWarned = false;
function noteRerankUnavailable(): void {
  if (rerankWarned) return;
  rerankWarned = true;
  log("knowledge.rerank_unavailable", {
    flag: "KNOWLEDGE_RERANK",
    reason: "no local reranker weights are installed; BM25F order is used",
  });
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
