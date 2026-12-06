/**
 * Phase 4, task 2: TF-IDF feature extraction (word + character n-grams).
 *
 * Pure TypeScript, deterministic, offline — no ML library needed for the
 * scale of this training set (a few hundred short messages). Features:
 *   - word unigrams + bigrams over normalize()'d tokens   (prefix "w:")
 *   - character 3–5 grams over the normalized string      (prefix "c:")
 * Character n-grams carry typo/spelling robustness ("bokking", "interpertation");
 * word n-grams carry exact phrasing and romanized Bengali/Hindi fragments.
 */
import { normalize } from "../rules/normalize";

export type TfidfModel = {
  /** feature string at each index (order = column order of weights) */
  features: string[];
  /** inverse document frequency per feature index */
  idf: number[];
};

export type SparseVector = { indices: number[]; values: number[] };

export const WORD_NGRAMS = [1, 2] as const;
export const CHAR_NGRAMS = [3, 4, 5] as const;

/** Raw count features for one message (before idf / normalization). */
export function extractCounts(text: string): Map<string, number> {
  const norm = normalize(text);
  const counts = new Map<string, number>();
  const bump = (k: string, by = 1) => counts.set(k, (counts.get(k) ?? 0) + by);

  // word n-grams
  const words = norm ? norm.split(" ") : [];
  for (const n of WORD_NGRAMS) {
    for (let i = 0; i + n <= words.length; i++) {
      bump(`w:${words.slice(i, i + n).join(" ")}`);
    }
  }

  // character n-grams over the normalized string (space-padded so that
  // word boundaries participate: " book" -> " bo", "ook", "ok ")
  const padded = ` ${norm} `;
  for (const n of CHAR_NGRAMS) {
    for (let i = 0; i + n <= padded.length; i++) {
      bump(`c:${padded.slice(i, i + n)}`);
    }
  }
  return counts;
}

/** Fit idf on a document-term count matrix (list of count maps). */
export function fitTfidf(docs: Array<Map<string, number>>): TfidfModel {
  const df = new Map<string, number>();
  for (const doc of docs) {
    for (const feature of doc.keys()) df.set(feature, (df.get(feature) ?? 0) + 1);
  }
  const features = [...df.keys()].sort();
  const n = docs.length;
  const idf = features.map((f) => {
    const d = df.get(f)!;
    return Math.log((n + 1) / (d + 1)) + 1;
  });
  return { features, idf };
}

/** Map count features onto a fitted model's columns; tf-idf + L2 normalize. */
export function vectorize(
  counts: Map<string, number>,
  model: TfidfModel,
): SparseVector {
  const indexOf = indexCache(model);
  const indices: number[] = [];
  const values: number[] = [];
  for (const [feature, tf] of counts) {
    const idx = indexOf.get(feature);
    if (idx === undefined) continue;
    indices.push(idx);
    values.push(tf * model.idf[idx]!);
  }
  // L2 normalize
  let norm = 0;
  for (const v of values) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm > 0) {
    for (let i = 0; i < values.length; i++) values[i] = values[i]! / norm;
  }
  indices.sort((a, b) => a - b); // deterministic column order
  const order = indices.map((_, i) => i).sort((a, b) => indices[a]! - indices[b]!);
  return {
    indices: order.map((i) => indices[i]!),
    values: order.map((i) => values[i]!),
  };
}

const weakCache = new WeakMap<TfidfModel, Map<string, number>>();
function indexCache(model: TfidfModel): Map<string, number> {
  let m = weakCache.get(model);
  if (!m) {
    m = new Map(model.features.map((f, i) => [f, i]));
    weakCache.set(model, m);
  }
  return m;
}

/** Dot product of a sparse vector with a dense weight row. */
export function dot(
  vec: SparseVector,
  weights: ArrayLike<number>,
): number {
  let s = 0;
  for (let i = 0; i < vec.indices.length; i++) {
    s += vec.values[i]! * weights[vec.indices[i]!]!;
  }
  return s;
}
