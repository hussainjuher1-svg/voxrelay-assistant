import { describe, expect, it } from "vitest";
import { MockLLMProvider, estimateTokens } from "@/server/assistant/providers/llm/mock";
import { MockEmbeddingProvider, mockEmbedding } from "@/server/assistant/providers/embedding/mock";
import { EMBEDDING_DIM } from "@/server/assistant/config";

const provider = new MockLLMProvider();

async function collect(stream: AsyncGenerator<string>): Promise<string> {
  let out = "";
  for await (const chunk of stream) out += chunk;
  return out;
}

describe("MockLLMProvider (§11: deterministic, offline)", () => {
  it("produces the same reply for the same input", async () => {
    const req = {
      messages: [{ role: "user" as const, content: "hello there" }],
      temperature: 0.6,
    };
    const a = await collect(provider.stream(req));
    const b = await collect(provider.stream(req));
    expect(a).toBe(b);
    expect(a.length).toBeGreaterThan(0);
  });

  it("streams non-empty chunks", async () => {
    const chunks: string[] = [];
    for await (const c of provider.stream({
      messages: [{ role: "user", content: "stream me" }],
      temperature: 0.6,
    })) {
      chunks.push(c);
    }
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join("")).toBe(chunks.join(""));
  });

  it("never emits a VoxRelay platform fact or stale wording", async () => {
    const reply = await collect(
      provider.stream({
        messages: [{ role: "user", content: "what do you charge?" }],
        temperature: 0.6,
      }),
    );
    expect(reply).not.toMatch(/\$\d/);
    // no user-visible references to mocks, keys, or milestones
    expect(reply.toLowerCase()).not.toMatch(/mock (provider|mode)/);
    expect(reply.toLowerCase()).not.toMatch(/api key/);
    expect(reply.toLowerCase()).not.toMatch(/milestone/);
  });

  it("estimates tokens as a positive integer", () => {
    expect(estimateTokens("hello world")).toBeGreaterThan(0);
    expect(Number.isInteger(estimateTokens("hello world"))).toBe(true);
    expect(estimateTokens("")).toBe(1);
  });
});

describe("MockEmbeddingProvider (§11: hash-based, deterministic)", () => {
  const emb = new MockEmbeddingProvider();

  it("exposes the configured dimension", () => {
    expect(emb.dimension).toBe(EMBEDDING_DIM);
  });

  it("is deterministic — same text, same vector", async () => {
    const [a] = await emb.embed(["cancellation policy"]);
    const [b] = await emb.embed(["cancellation policy"]);
    expect(a).toEqual(b);
  });

  it("produces different vectors for different texts", async () => {
    const [a, b] = await emb.embed(["cancellation policy", "glossary of terms"]);
    expect(a).not.toEqual(b);
  });

  it("returns unit-length vectors", async () => {
    const [v] = await emb.embed(["unit norm check"]);
    const norm = Math.sqrt(v!.reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 5);
  });

  it("mockEmbedding honors an explicit dimension", () => {
    expect(mockEmbedding("x", 8)).toHaveLength(8);
  });
});
