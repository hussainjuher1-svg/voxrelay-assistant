/**
 * The local embedding layer.
 *
 * Rules this file exists to keep:
 *   - **no network at runtime.** The model lives in `models/` in this repo and
 *     is loaded with `allowRemoteModels = false`. If the files are missing the
 *     layer reports itself unavailable and retrieval stays lexical; it never
 *     reaches for a download.
 *   - **no LLM.** This is an encoder that turns text into 384 numbers. It
 *     generates nothing.
 *   - **cheap.** One quantized (INT8) ONNX model, loaded once per process.
 *     Measured on this machine: model load ≈ 320 ms once, query embedding
 *     p50 ≈ 2 ms / p95 ≈ 5 ms after that.
 *   - **honest about staleness.** `knowledge/embeddings.json` records a
 *     signature over the indexed text. Change an entry without re-running
 *     `npm run embed:index` and `corpus.ts` switches the semantic score off
 *     rather than ranking today's entries against yesterday's vectors.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { log } from "@/server/lib/logger";

export const EMBED_MODEL = "Xenova/all-MiniLM-L6-v2";
export const EMBED_DIMS = 384;

const MODEL_DIR = path.join(process.cwd(), "models");
const INDEX_PATH = path.join(process.cwd(), "knowledge", "embeddings.json");

export type EmbeddingIndex = {
  model: string;
  dims: number;
  builtAt: string;
  /** sha256 over `id\ntext` for every indexed entry, in id order */
  signature: string;
  entries: Record<string, number[]>;
};

type Extractor = (
  texts: string[],
  options: { pooling: "mean"; normalize: boolean },
) => Promise<{ data: Float32Array | number[]; dims: number[] }>;

/**
 * Process-wide state.
 *
 * Deliberately on `globalThis` rather than in module scope: this file is
 * reachable through two specifiers (`@/server/assistant/knowledge/embeddings`
 * and `./embeddings`), and under tsx those are two module instances with two
 * empty caches. The query vector written by the async edge would then be
 * invisible to retrieval, and the model would load twice. One object on
 * `globalThis` makes the layer a singleton however it was imported.
 */
type Shared = {
  index: EmbeddingIndex | null;
  indexLoaded: boolean;
  indexReason: string | null;
  vectors: Map<string, Float32Array>;
  queryCache: Map<string, Float32Array>;
  extractor: Promise<Extractor | null> | null;
  modelReason: string | null;
  modelLoadMs: number | null;
};

const GLOBAL_KEY = "__voxrelayEmbeddings__";
const g = globalThis as unknown as Record<string, Shared | undefined>;
const shared: Shared =
  g[GLOBAL_KEY] ??
  (g[GLOBAL_KEY] = {
    index: null,
    indexLoaded: false,
    indexReason: null,
    vectors: new Map(),
    queryCache: new Map(),
    extractor: null,
    modelReason: null,
    modelLoadMs: null,
  });

const QUERY_CACHE_MAX = 256;

/** What a thing is indexed as: one line, lowercase, no markup. */
export function entryText(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** sha256 over `id\ntext` pairs — the fingerprint of an index build. */
export function embeddingSignature(pairs: Array<{ id: string; text: string }>): string {
  const hash = createHash("sha256");
  for (const pair of [...pairs].sort((a, b) => a.id.localeCompare(b.id))) {
    hash.update(`${pair.id}\n${entryText(pair.text)}\n`);
  }
  return hash.digest("hex").slice(0, 32);
}

export function loadEmbeddingIndex(): EmbeddingIndex | null {
  if (shared.indexLoaded) return shared.index;
  shared.indexLoaded = true;
  if (!existsSync(INDEX_PATH)) {
    shared.indexReason = "no index file";
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(INDEX_PATH, "utf8")) as EmbeddingIndex;
    if (parsed.model !== EMBED_MODEL || parsed.dims !== EMBED_DIMS) {
      shared.indexReason = `index is ${parsed.model}/${parsed.dims}, expected ${EMBED_MODEL}/${EMBED_DIMS}`;
      return null;
    }
    for (const [id, values] of Object.entries(parsed.entries)) {
      shared.vectors.set(id, Float32Array.from(values));
    }
    shared.index = parsed;
    return shared.index;
  } catch (error) {
    shared.indexReason = error instanceof Error ? error.message : String(error);
    return null;
  }
}

export function embeddingIndexReason(): string | null {
  loadEmbeddingIndex();
  return shared.indexReason;
}

export function entryVector(id: string): Float32Array | null {
  loadEmbeddingIndex();
  return shared.vectors.get(id) ?? null;
}

export function entryVectorCount(): number {
  loadEmbeddingIndex();
  return shared.vectors.size;
}

/* ------------------------------------------------------------------ */
/* the model                                                           */
/* ------------------------------------------------------------------ */

/**
 * Is the *model* available? Deliberately says nothing about the index — this is
 * what `npm run embed:index` needs before an index exists. Whether the index is
 * fresh enough to score with is decided in `corpus.ts`.
 */
export function semanticEnabled(): boolean {
  if (process.env.KNOWLEDGE_SEMANTIC === "0") return false;
  return existsSync(
    path.join(MODEL_DIR, "Xenova", "all-MiniLM-L6-v2", "onnx", "model_quantized.onnx"),
  );
}

async function getExtractor(): Promise<Extractor | null> {
  if (!semanticEnabled()) return null;
  if (shared.extractor) return shared.extractor;
  const started = Date.now();
  shared.extractor = (async () => {
    try {
      /* `require`, not `import()`: under tsx a dynamic specifier is rewritten
       * into a data: URL module that cannot resolve a bare package name. A
       * runtime require from the project root works in tsx, in vitest and in the
       * Next server (which lists this package as external). */
      const req = createRequire(path.join(process.cwd(), "package.json"));
      const mod = req("@huggingface/transformers") as unknown as {
        env: { cacheDir?: string; allowRemoteModels: boolean; localModelPath: string };
        pipeline: (
          task: string,
          model: string,
          opts: Record<string, unknown>,
        ) => Promise<Extractor>;
      };
      /* local files only. This is the line that matters: without it a missing
       * model turns into a network request, which is forbidden here. */
      mod.env.allowRemoteModels = false;
      mod.env.localModelPath = MODEL_DIR;
      mod.env.cacheDir = MODEL_DIR;
      const pipe = await mod.pipeline("feature-extraction", EMBED_MODEL, { dtype: "q8" });
      shared.modelLoadMs = Date.now() - started;
      log("knowledge.embedder_ready", { model: EMBED_MODEL, loadMs: shared.modelLoadMs });
      return pipe;
    } catch (error) {
      shared.modelReason = error instanceof Error ? error.message : String(error);
      log("knowledge.embedder_unavailable", { model: EMBED_MODEL, reason: shared.modelReason });
      return null;
    }
  })();
  return shared.extractor;
}

export async function embedTexts(texts: string[]): Promise<Float32Array[] | null> {
  if (texts.length === 0) return null;
  const extractor = await getExtractor();
  if (!extractor) return null;
  const out = await extractor(texts.map(entryText), { pooling: "mean", normalize: true });
  const data = out.data instanceof Float32Array ? out.data : Float32Array.from(out.data);
  const vectors: Float32Array[] = [];
  for (let i = 0; i < texts.length; i += 1) {
    vectors.push(data.subarray(i * EMBED_DIMS, (i + 1) * EMBED_DIMS));
  }
  return vectors;
}

/**
 * Load the model in the background so the first real turn does not pay for it.
 *
 * Fire-and-forget on purpose: nothing waits on this, and if the files are
 * missing it resolves to null and retrieval stays lexical. Measured cost of the
 * load is ~430 ms on this machine — noticeable once, invisible after.
 */
export function warmEmbedder(): void {
  if (!semanticEnabled()) return;
  void getExtractor();
}

/* ------------------------------------------------------------------ */
/* query vectors, cached by exact text                                  */
/* ------------------------------------------------------------------ */

/**
 * Embed a query and keep it for the synchronous retrieval path.
 *
 * `knowledgeReply()` is synchronous all the way down — the dialog machine calls
 * it from inside a rules pass — so the vector cannot be awaited there. The async
 * edge (`runAssistant`, the bank runner, scripts) calls this first, and
 * retrieval picks the vector up by exact text. No vector, no semantic score:
 * the lexical score stands on its own.
 */
export async function prepareQuery(text: string): Promise<Float32Array | null> {
  if (!semanticEnabled()) return null;
  const key = entryText(text);
  if (!key) return null;
  const cached = shared.queryCache.get(key);
  if (cached) return cached;
  const embedded = await embedTexts([key]);
  const vector = embedded?.[0] ?? null;
  if (vector) {
    if (shared.queryCache.size >= QUERY_CACHE_MAX) {
      const oldest = shared.queryCache.keys().next().value;
      if (oldest !== undefined) shared.queryCache.delete(oldest);
    }
    shared.queryCache.set(key, vector);
  }
  return vector;
}

export function queryVectorFor(text: string): Float32Array | null {
  if (!semanticEnabled()) return null;
  return shared.queryCache.get(entryText(text)) ?? null;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

export function semanticStatus(): {
  enabled: boolean;
  model: string;
  dims: number;
  indexed: number;
  signature: string | null;
  reason: string | null;
  modelLoadMs: number | null;
} {
  const idx = loadEmbeddingIndex();
  return {
    enabled: semanticEnabled(),
    model: EMBED_MODEL,
    dims: EMBED_DIMS,
    indexed: shared.vectors.size,
    signature: idx?.signature ?? null,
    reason: shared.indexReason ?? shared.modelReason,
    modelLoadMs: shared.modelLoadMs,
  };
}
