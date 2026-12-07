/**
 * Build `knowledge/embeddings.json` — the vector side of the corpus.
 *
 *   npm run embed:index
 *
 * Every approved and quoted entry is embedded from the same text the semantic
 * scorer uses at query time (`semanticText` in `corpus.ts`), plus one vector per
 * corpus id. The file records a signature over `id\ntext` so retrieval can tell
 * that the index no longer describes the corpus and switch itself off instead
 * of ranking against stale vectors.
 *
 * Deterministic input, deterministic output: re-running on an unchanged corpus
 * writes the same signature. Nothing here talks to the network — the model comes
 * from `models/` in this repo.
 */
import "dotenv/config";
import { writeFileSync } from "node:fs";
import path from "node:path";
import {
  EMBED_DIMS,
  EMBED_MODEL,
  embedTexts,
  embeddingSignature,
  entryText,
  semanticEnabled,
} from "../src/server/assistant/knowledge/embeddings";
import { getCorpus, semanticText } from "../src/server/assistant/knowledge/corpus";

async function main() {
  if (!semanticEnabled()) {
    console.error(
      "embed:index — the embedding layer is unavailable (no model in models/, or KNOWLEDGE_SEMANTIC=0).",
    );
    process.exit(1);
  }
  const corpus = getCorpus();
  const pairs = corpus.entries.map((entry) => ({ id: entry.id, text: semanticText(entry) }));
  const started = Date.now();
  const vectors = await embedTexts(pairs.map((p) => p.text));
  if (!vectors) {
    console.error("embed:index — model produced no vectors");
    process.exit(1);
  }
  const entries: Record<string, number[]> = {};
  pairs.forEach((pair, i) => {
    /* 6 decimals is plenty for cosine ranking and keeps the file readable */
    entries[pair.id] = Array.from(vectors[i]!, (v) => Number(v.toFixed(6)));
  });
  const out = {
    model: EMBED_MODEL,
    dims: EMBED_DIMS,
    builtAt: new Date().toISOString(),
    signature: embeddingSignature(pairs.map((p) => ({ id: p.id, text: entryText(p.text) }))),
    entries,
  };
  const file = path.join(process.cwd(), "knowledge", "embeddings.json");
  writeFileSync(file, `${JSON.stringify(out, null, 1)}\n`);
  console.log(
    `embed:index — ${pairs.length} entries · ${EMBED_DIMS} dims · ${Date.now() - started} ms · ${path.relative(process.cwd(), file)}`,
  );
}

void main();
