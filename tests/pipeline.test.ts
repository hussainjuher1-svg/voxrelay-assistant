import "dotenv/config";
import { afterAll, describe, expect, it } from "vitest";
import postgres from "postgres";
import { randomUUID } from "node:crypto";
import { ingestDocument, reindexDocument, IngestError } from "@/server/ingest/pipeline";

const url =
  process.env.DATABASE_URL ??
  "postgres://postgres:postgres@127.0.0.1:5432/voxrelay";

const sql = postgres(url, { connect_timeout: 5, max: 1 });

function mdFile(text: string) {
  return {
    filename: "doc.md",
    mime: "text/markdown",
    bytes: new TextEncoder().encode(text),
  };
}

const BASE = {
  category: "faq" as const,
  language: "en",
  visibility: "public" as const,
  version: 1,
};

describe("ingest pipeline (§9)", () => {
  it("ingests markdown into active document with embedded chunks", async () => {
    const title = `Pipeline Test A ${randomUUID().slice(0, 8)} (SAMPLE)`;
    const result = await ingestDocument(
      { ...BASE, title },
      mdFile(`# ${title}\n\nSome paragraph content for chunking and embedding.\n\n## Sub\n\nMore content here.`),
    );
    expect(result.status).toBe("active");
    expect(result.chunkCount).toBeGreaterThanOrEqual(1);
    expect(result.contentHash).toMatch(/^[0-9a-f]{64}$/);

    const chunks = await sql`
      SELECT c.id, c.embedding IS NOT NULL AS embedded, c.tsv IS NOT NULL AS has_tsv
      FROM chunks c JOIN documents d ON d.id = c.document_id
      WHERE d.id = ${result.documentId}
    `;
    expect(chunks.length).toBe(result.chunkCount);
    expect(chunks.every((c) => c.embedded === true)).toBe(true);
    expect(chunks.every((c) => c.has_tsv === true)).toBe(true);
  });

  it("is idempotent — same content re-ingest creates no duplicates", async () => {
    const title = `Pipeline Test B ${randomUUID().slice(0, 8)} (SAMPLE)`;
    const body = `# ${title}\n\nIdentical content for the idempotency check.`;
    const first = await ingestDocument({ ...BASE, title }, mdFile(body));
    expect(first.deduped).toBe(false);

    const second = await ingestDocument({ ...BASE, title }, mdFile(body));
    expect(second.deduped).toBe(true);
    expect(second.documentId).toBe(first.documentId);
    expect(second.chunkCount).toBe(first.chunkCount);

    const rows = await sql`
      SELECT count(*)::int AS n FROM documents WHERE title = ${title}
    `;
    expect(rows[0]!.n).toBe(1);
  });

  it("versioning — new version supersedes the old active document", async () => {
    const title = `Pipeline Test C ${randomUUID().slice(0, 8)} (SAMPLE)`;
    const v1 = await ingestDocument(
      { ...BASE, title, version: 1 },
      mdFile(`# ${title}\n\nVersion one content.`),
    );
    expect(v1.status).toBe("active");

    const v2 = await ingestDocument(
      { ...BASE, title, version: 2 },
      mdFile(`# ${title}\n\nVersion two content, different text.`),
    );
    expect(v2.status).toBe("active");
    expect(v2.supersededId).toBe(v1.documentId);

    const old = await sql`SELECT status FROM documents WHERE id = ${v1.documentId}`;
    expect(old[0]!.status).toBe("superseded");

    // retrieval visibility rule (§8): only active docs count
    const active = await sql`
      SELECT count(*)::int AS n FROM documents
      WHERE title = ${title} AND status = 'active'
    `;
    expect(active[0]!.n).toBe(1);
  });

  it("marks parse failures as failed with a message (never indexes nothing)", async () => {
    const title = `Pipeline Test D ${randomUUID().slice(0, 8)} (SAMPLE)`;
    const result = await ingestDocument(
      { ...BASE, title },
      { filename: "empty.txt", mime: "text/plain", bytes: new Uint8Array() },
    );
    expect(result.status).toBe("failed");
    expect(result.errorMessage).toBeTruthy();

    const row = await sql`SELECT status, error_message FROM documents WHERE id = ${result.documentId}`;
    expect(row[0]!.status).toBe("failed");
    expect(row[0]!.error_message).toBeTruthy();
  });

  it("rejects disallowed files without creating a row", async () => {
    const title = `Pipeline Test E ${randomUUID().slice(0, 8)}`;
    await expect(
      ingestDocument(
        { ...BASE, title },
        { filename: "evil.exe", mime: "application/x-msdownload", bytes: new Uint8Array([1]) },
      ),
    ).rejects.toBeInstanceOf(IngestError);

    const rows = await sql`SELECT count(*)::int AS n FROM documents WHERE title = ${title}`;
    expect(rows[0]!.n).toBe(0);
  });

  it("re-index re-embeds chunks and returns the document to active", async () => {
    const title = `Pipeline Test F ${randomUUID().slice(0, 8)} (SAMPLE)`;
    const ingested = await ingestDocument(
      { ...BASE, title },
      mdFile(`# ${title}\n\nContent that will lose its embeddings and get them back.`),
    );
    expect(ingested.status).toBe("active");

    // wipe embeddings to simulate a failed/partial embed or a model switch
    await sql`UPDATE chunks SET embedding = NULL WHERE document_id = ${ingested.documentId}`;

    const result = await reindexDocument(ingested.documentId);
    expect(result.status).toBe("active");
    expect(result.embedded).toBe(result.chunkCount);

    const nulls = await sql`
      SELECT count(*)::int AS n FROM chunks
      WHERE document_id = ${ingested.documentId} AND embedding IS NULL
    `;
    expect(nulls[0]!.n).toBe(0);
  });

  afterAll(async () => {
    // remove this suite's documents so the admin list stays clean
    await sql`DELETE FROM documents WHERE title LIKE 'Pipeline Test%'`;
    await sql.end();
  });
});
