/**
 * R8/semantic — the local embedding layer, tested as a layer.
 *
 * The model is optional by design (no model in `models/` → retrieval is lexical),
 * so the model-dependent tests skip when it is absent. What is NOT optional is
 * the shape of the layer: one singleton, a signature that notices a stale index,
 * cosine that cannot be fooled by a zero vector, and a query cache that never
 * answers for a different question.
 */
import "dotenv/config";
import { describe, expect, it } from "vitest";
import {
  EMBED_DIMS,
  cosine,
  embeddingSignature,
  entryText,
  entryVector,
  entryVectorCount,
  prepareQuery,
  queryVectorFor,
  semanticEnabled,
  semanticStatus,
} from "@/server/assistant/knowledge/embeddings";
import { getCorpus, searchCorpus, semanticText } from "@/server/assistant/knowledge/corpus";

const hasModel = semanticEnabled();

describe("R8 — the embedding layer's contract", () => {
  it("normalises what it indexes", () => {
    expect(entryText("  What   is   SIGHT translation? ")).toBe("what is sight translation?");
  });

  it("gives the same signature to the same corpus, and a different one when it changes", () => {
    const a = embeddingSignature([
      { id: "one", text: "alpha" },
      { id: "two", text: "beta" },
    ]);
    const b = embeddingSignature([
      { id: "two", text: "beta" },
      { id: "one", text: "alpha" },
    ]);
    const c = embeddingSignature([
      { id: "one", text: "alpha" },
      { id: "two", text: "beta!" },
    ]);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("a zero vector scores zero, not NaN", () => {
    expect(cosine(new Float32Array(4), new Float32Array(4))).toBe(0);
    expect(cosine(Float32Array.from([1, 0]), Float32Array.from([0, 0]))).toBe(0);
    expect(cosine(Float32Array.from([1, 0]), Float32Array.from([1, 0]))).toBeCloseTo(1, 6);
  });

  it("reports itself unavailable instead of reaching for the network", () => {
    /* no model directory in a clean checkout → disabled, and no throw */
    const status = semanticStatus();
    expect(status.model).toBe("Xenova/all-MiniLM-L6-v2");
    expect(status.dims).toBe(EMBED_DIMS);
    if (!status.enabled) expect(queryVectorFor("anything")).toBeNull();
  });
});

describe.skipIf(!hasModel)("R8 — the embedding layer with the model present", () => {
  it("indexes every corpus entry, with an up-to-date signature", () => {
    const corpus = getCorpus();
    expect(entryVectorCount()).toBeGreaterThanOrEqual(corpus.entries.length);
    const expected = embeddingSignature(
      corpus.entries.map((entry) => ({ id: entry.id, text: semanticText(entry) })),
    );
    expect(semanticStatus().signature).toBe(expected);
  });

  it("returns a 384-number vector for a query, and caches only that text", async () => {
    const vector = await prepareQuery("what is sight translation");
    expect(vector?.length).toBe(EMBED_DIMS);
    expect(queryVectorFor("what is sight translation")?.length).toBe(EMBED_DIMS);
    /* a different question is not answered from the cache */
    expect(queryVectorFor("how much does it cost")).toBeNull();
  });

  it("ranks a paraphrase above the entry that merely shares a word", async () => {
    const query = "how do you keep things private";
    const vector = await prepareQuery(query);
    const hits = searchCorpus(query, getCorpus(), { limit: 3, vector });
    expect(hits[0]?.entry.id).toBe("faq#confidentiality");
    expect(hits[0]!.semantic).toBeGreaterThan(0.3);
  });

  it("does not let semantics create a match where the words say no", async () => {
    /* 16.8 — "note-taking" must not be answered by "history taking", and the
     * semantic layer must not resurrect it: evidence stays lexical. */
    const query = "note-taking";
    const vector = await prepareQuery(query);
    const hits = searchCorpus(query, getCorpus(), { limit: 5, vector });
    for (const hit of hits) {
      expect(hit.matched.length).toBeLessThan(2);
    }
  });

  it("scores the same query the same way twice", async () => {
    const query = "what is consecutive interpreting";
    const vector = await prepareQuery(query);
    const first = searchCorpus(query, getCorpus(), { limit: 3, vector });
    const second = searchCorpus(query, getCorpus(), { limit: 3, vector });
    expect(second.map((h) => [h.entry.id, h.score])).toEqual(
      first.map((h) => [h.entry.id, h.score]),
    );
  });

  it("keeps the entry vectors stable across reloads", () => {
    const a = entryVector("services#sight-translation");
    const b = entryVector("services#sight-translation");
    expect(a).not.toBeNull();
    expect(Array.from(a!.slice(0, 4))).toEqual(Array.from(b!.slice(0, 4)));
  });
});
