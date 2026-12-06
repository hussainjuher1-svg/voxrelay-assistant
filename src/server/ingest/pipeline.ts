import { createHash } from "node:crypto";
import { and, count, eq, ne } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { assistantConfig } from "@/server/assistant/config";
import { cleanText } from "./clean";
import { chunkText, contentForEmbedding } from "./chunk";
import { isAllowedFile, parseFile } from "./parse";
import { embedChunkRows } from "./embed";

/**
 * Ingestion pipeline (§9): parse -> clean -> chunk -> embed -> store,
 * with status transitions processing -> active | failed, idempotency by
 * content_hash, and versioning (same title+category supersedes the old).
 */

export type Category =
  (typeof schema.documentCategoryEnum.enumValues)[number];
export type Visibility =
  (typeof schema.documentVisibilityEnum.enumValues)[number];

export type IngestMetadata = {
  title: string;
  category: Category;
  language: string;
  visibility: Visibility;
  version: number;
  effectiveDate?: string | null;
  expiresAt?: string | null;
  sourceUrl?: string | null;
};

export type IngestFile = {
  filename: string;
  mime: string;
  bytes: Uint8Array;
};

export type IngestResult = {
  documentId: string;
  status: "active" | "failed";
  chunkCount: number;
  contentHash: string | null;
  supersededId: string | null;
  deduped: boolean;
  errorMessage: string | null;
};

export class IngestError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
    this.name = "IngestError";
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function toDate(value: string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
}

export async function ingestDocument(
  meta: IngestMetadata,
  file: IngestFile,
): Promise<IngestResult> {
  const db = getDb();

  // --- validation (no DB row for invalid uploads) ---
  const allowed = isAllowedFile(file.filename, file.mime);
  if (!allowed.ok) throw new IngestError(allowed.reason ?? "File not allowed");
  if (file.bytes.byteLength > assistantConfig.upload.maxBytes) {
    throw new IngestError(
      `File exceeds ${assistantConfig.upload.maxBytes} bytes`,
      413,
    );
  }
  if (!meta.title.trim()) throw new IngestError("Title is required");
  if (!/^[a-z]{2}(-[A-Z]{2})?$/.test(meta.language)) {
    throw new IngestError(`Invalid language tag: ${meta.language}`);
  }
  if (!Number.isInteger(meta.version) || meta.version < 1) {
    throw new IngestError("Version must be a positive integer");
  }

  // --- parse ---
  const parsed = await parseFile(file.filename, file.mime, file.bytes);
  if (parsed.error || !parsed.text) {
    const message = parsed.error ?? "No extractable text.";
    const [row] = await db
      .insert(schema.documents)
      .values({
        title: meta.title,
        category: meta.category,
        language: meta.language,
        visibility: meta.visibility,
        version: meta.version,
        status: "failed",
        errorMessage: message,
        effectiveDate: toDate(meta.effectiveDate),
        expiresAt: toDate(meta.expiresAt),
        sourceUrl: meta.sourceUrl ?? null,
      })
      .returning({ id: schema.documents.id });
    return {
      documentId: row!.id,
      status: "failed",
      chunkCount: 0,
      contentHash: null,
      supersededId: null,
      deduped: false,
      errorMessage: message,
    };
  }

  const cleaned = cleanText(parsed.text);
  const contentHash = sha256(cleaned);

  // --- idempotency: same title + same content_hash already active -> no-op ---
  const [dupe] = await db
    .select({ id: schema.documents.id })
    .from(schema.documents)
    .where(
      and(
        eq(schema.documents.title, meta.title),
        eq(schema.documents.status, "active"),
        eq(schema.documents.contentHash, contentHash),
      ),
    )
    .limit(1);
  if (dupe) {
    const [{ count: chunkCount }] = await db
      .select({ count: count() })
      .from(schema.chunks)
      .where(eq(schema.chunks.documentId, dupe.id));
    return {
      documentId: dupe.id,
      status: "active",
      chunkCount: Number(chunkCount ?? 0),
      contentHash,
      supersededId: null,
      deduped: true,
      errorMessage: null,
    };
  }

  // --- insert processing row ---
  const [doc] = await db
    .insert(schema.documents)
    .values({
      title: meta.title,
      category: meta.category,
      language: meta.language,
      visibility: meta.visibility,
      version: meta.version,
      status: "processing",
      contentHash,
      effectiveDate: toDate(meta.effectiveDate),
      expiresAt: toDate(meta.expiresAt),
      sourceUrl: meta.sourceUrl ?? null,
    })
    .returning({ id: schema.documents.id });

  try {
    // --- chunk ---
    const drafts = chunkText(cleaned);
    if (drafts.length === 0) {
      throw new Error("No content blocks produced after cleaning");
    }
    await db.insert(schema.chunks).values(
      drafts.map((d) => ({
        documentId: doc!.id,
        ordinal: d.ordinal,
        headingPath: d.headingPath || null,
        content: d.content,
        contentForEmbedding: contentForEmbedding(
          meta.title,
          d.headingPath,
          d.content,
        ),
        tokenCount: d.tokenCount,
        language: meta.language,
      })),
    );

    // --- embed ---
    const chunkRows = await db
      .select({ id: schema.chunks.id, text: schema.chunks.contentForEmbedding })
      .from(schema.chunks)
      .where(eq(schema.chunks.documentId, doc!.id));
    await embedChunkRows(chunkRows);

    // --- activate + supersede previous active docs with same title+category ---
    await db
      .update(schema.documents)
      .set({ status: "active", errorMessage: null })
      .where(eq(schema.documents.id, doc!.id));

    const previous = await db
      .select({ id: schema.documents.id })
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.title, meta.title),
          eq(schema.documents.category, meta.category),
          eq(schema.documents.status, "active"),
          ne(schema.documents.id, doc!.id),
        ),
      );
    for (const p of previous) {
      await db
        .update(schema.documents)
        .set({ status: "superseded" })
        .where(eq(schema.documents.id, p.id));
    }

    return {
      documentId: doc!.id,
      status: "active",
      chunkCount: drafts.length,
      contentHash,
      supersededId: previous[0]?.id ?? null,
      deduped: false,
      errorMessage: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "ingest failed";
    await db
      .update(schema.documents)
      .set({ status: "failed", errorMessage: message })
      .where(eq(schema.documents.id, doc!.id));
    return {
      documentId: doc!.id,
      status: "failed",
      chunkCount: 0,
      contentHash,
      supersededId: null,
      deduped: false,
      errorMessage: message,
    };
  }
}

/** Re-embed existing chunks (fresh model / after a failed embed), then activate. */
export async function reindexDocument(documentId: string): Promise<{
  chunkCount: number;
  embedded: number;
  status: "active" | "failed";
  errorMessage: string | null;
}> {
  const db = getDb();
  const [doc] = await db
    .select()
    .from(schema.documents)
    .where(eq(schema.documents.id, documentId))
    .limit(1);
  if (!doc) throw new IngestError("Document not found", 404);

  const chunkRows = await db
    .select({ id: schema.chunks.id, text: schema.chunks.contentForEmbedding })
    .from(schema.chunks)
    .where(eq(schema.chunks.documentId, documentId));

  if (chunkRows.length === 0) {
    await db
      .update(schema.documents)
      .set({ status: "failed", errorMessage: "No chunks to re-index" })
      .where(eq(schema.documents.id, documentId));
    return {
      chunkCount: 0,
      embedded: 0,
      status: "failed",
      errorMessage: "No chunks to re-index",
    };
  }

  try {
    const embedded = await embedChunkRows(chunkRows);
    await db
      .update(schema.documents)
      .set({ status: "active", errorMessage: null })
      .where(eq(schema.documents.id, documentId));
    return {
      chunkCount: chunkRows.length,
      embedded,
      status: "active",
      errorMessage: null,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "re-index failed";
    await db
      .update(schema.documents)
      .set({ status: "failed", errorMessage: message })
      .where(eq(schema.documents.id, documentId));
    return {
      chunkCount: chunkRows.length,
      embedded: 0,
      status: "failed",
      errorMessage: message,
    };
  }
}
