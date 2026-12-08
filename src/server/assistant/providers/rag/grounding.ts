/**
 * Retrieval for the bounded synthesizer — the "R" in RAG, and the only source
 * of truth the model is allowed to use.
 *
 * The contract this module enforces, and which the prompt then repeats to the
 * model, is: a synthesis may say ONLY what is in these chunks, and must cite the
 * `Source:` line of any chunk it uses. Everything here is measured against the
 * material that actually exists (approved `knowledge/*.md`, any
 * `knowledge/imported/*.json`, and the language list from
 * `data/languages.yaml`), never against the model's memory.
 *
 * Two properties matter more than relevance:
 *
 *  1. A chunk carries its own citation. `label` comes from the entry, so the
 *     model cannot invent a source for a chunk that had none, and a chunk with
 *     no label is dropped rather than synthesized from anonymously.
 *  2. No chunk means no answer. `groundAnswer` returns an empty list and the
 *     caller must abstain — this is the whole safety story for the LLM path, and
 *     it is decided deterministically before the model is called.
 */
import { getCorpus, searchCorpus, extractSpan, type CorpusEntry } from "../../knowledge/corpus";
import { assistantConfig } from "../../config";
import { allLanguages, displayName } from "../../dialog/languages";

export type GroundingChunk = {
  /** stable id, used to reject a citation the model invented */
  id: string;
  /** exactly what goes after "Source:" — taken from the entry, never composed */
  label: string;
  url?: string;
  title: string;
  /** the contiguous span of the source this chunk stands for */
  text: string;
  /** lexical score, kept for observability rather than ranking */
  score: number;
};

export type Grounding = {
  query: string;
  chunks: GroundingChunk[];
  /** why there is nothing: for the debug log, never shown to a person */
  reason?: "no-query" | "no-match" | "no-labelled-source";
};

/**
 * The floor below which a hit is a coincidence rather than a subject. Two
 * matched terms is what the corpus gate already requires of the second chance
 * (see knowledge/corpus.ts), and using the same number here means the LLM path
 * cannot be MORE permissive than the deterministic one it sits behind.
 */
const MIN_MATCHED_TERMS = 2;

function spanFor(entry: CorpusEntry, matched: string[]): string {
  return extractSpan(entry, matched, 3).trim();
}

/**
 * Top 3–5 chunks. The bound is enforced here, not in the prompt: a model handed
 * thirty chunks will use thirty, and the citation contract gets diluted.
 */
export function groundAnswer(
  query: string,
  opts: { limit?: number } = {},
): Grounding {
  const q = query.trim();
  if (!q) return { query: q, chunks: [], reason: "no-query" };

  const limit = Math.min(5, Math.max(3, opts.limit ?? assistantConfig.rag.maxChunks));
  const corpus = getCorpus();
  const hits = searchCorpus(q, corpus, { limit: limit * 2 });

  const chunks: GroundingChunk[] = [];
  const seen = new Set<string>();
  for (const hit of hits) {
    if (chunks.length >= limit) break;
    if (seen.has(hit.entry.id)) continue;
    /* A hit that shares a single word with the question is the "note-taking
     * answered by history taking" failure; the deterministic path refuses it and
     * so does this one. */
    if (hit.matched.length < MIN_MATCHED_TERMS && !hit.phrase) continue;
    if (!hit.entry.label || !hit.entry.label.trim()) continue;
    const text = spanFor(hit.entry, hit.matched);
    if (!text) continue;
    seen.add(hit.entry.id);
    chunks.push({
      id: hit.entry.id,
      label: hit.entry.label,
      ...(hit.entry.url ? { url: hit.entry.url } : {}),
      title: hit.entry.fields.title,
      text,
      score: Math.round(hit.score * 1000) / 1000,
    });
  }

  if (chunks.length === 0) {
    return {
      query: q,
      chunks: [],
      reason: hits.length === 0 ? "no-match" : "no-labelled-source",
    };
  }
  return { query: q, chunks };
}

/**
 * The language list, as a chunk. "do you support Nepali" is answered from
 * `data/languages.yaml`, not from the model's guess about what VoxRelay covers —
 * so it is retrieved as a source like anything else.
 */
export function languageChunk(): GroundingChunk | null {
  const names = allLanguages()
    .map((l) =>
      l.status === "supported" ? displayName(l) : `${displayName(l)} (on request)`,
    )
    .filter(Boolean);
  if (names.length === 0) return null;
  return {
    id: "data/languages.yaml",
    label: "Supported Languages",
    title: "Languages VoxRelay covers",
    text: names.join(", "),
    score: 1,
  };
}
