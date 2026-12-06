import { eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { assistantConfig } from "@/server/assistant/config";
import { getEmbeddingProvider } from "@/server/assistant/providers";

/**
 * Embedding stage (§9): batches through the EmbeddingProvider with
 * exponential-backoff retries. Idempotent: overwrites embeddings for the
 * chunk rows it is given; re-running creates no duplicates.
 */

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function embedWithRetry(
  texts: string[],
  signal?: AbortSignal,
): Promise<number[][]> {
  const provider = getEmbeddingProvider();
  const maxAttempts = assistantConfig.ingest.embedMaxAttempts;
  const base = assistantConfig.retries.baseDelayMs;
  let attempt = 0;
  for (;;) {
    try {
      return await provider.embed(texts, signal);
    } catch (err) {
      attempt += 1;
      if (attempt >= maxAttempts) throw err;
      const delay = base * 2 ** (attempt - 1);
      await sleep(delay);
    }
  }
}

/** Embed a list of {id, text} chunk rows in batches; updates vectors in place. */
export async function embedChunkRows(
  items: Array<{ id: string; text: string }>,
  signal?: AbortSignal,
): Promise<number> {
  const db = getDb();
  const size = assistantConfig.ingest.embedBatchSize;
  let embedded = 0;
  for (let i = 0; i < items.length; i += size) {
    const slice = items.slice(i, i + size);
    const vectors = await embedWithRetry(
      slice.map((s) => s.text),
      signal,
    );
    for (let j = 0; j < slice.length; j++) {
      await db
        .update(schema.chunks)
        .set({ embedding: vectors[j]! })
        .where(eq(schema.chunks.id, slice[j]!.id));
      embedded += 1;
    }
  }
  return embedded;
}
