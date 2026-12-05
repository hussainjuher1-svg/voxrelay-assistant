import type { EmbeddingProvider } from "../types";
import { fnv1a } from "../llm/mock";
import { EMBEDDING_DIM } from "../../config";

/**
 * Deterministic hash-based embeddings (§11 Mock provider).
 * Same text -> same vector, every run, no network.
 * Not semantic — retrieval quality comes from the real embedding
 * provider (multilingual, e.g. text-embedding-3-small / bge-m3).
 */

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function mockEmbedding(text: string, dim = EMBEDDING_DIM): number[] {
  const rand = mulberry32(fnv1a(text));
  const vec: number[] = new Array(dim);
  let norm = 0;
  for (let i = 0; i < dim; i++) {
    const v = rand() - 0.5;
    vec[i] = v;
    norm += v * v;
  }
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < dim; i++) {
    vec[i] = (vec[i]! / norm) * 1;
  }
  return vec;
}

export class MockEmbeddingProvider implements EmbeddingProvider {
  readonly name = "mock";
  readonly model = process.env.EMBEDDING_MODEL || "mock-embed";
  readonly dimension = EMBEDDING_DIM;

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((t) => mockEmbedding(t, this.dimension));
  }
}
