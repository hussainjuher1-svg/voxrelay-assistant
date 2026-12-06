import { z } from "zod";
import { desc, sql } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { requireAdmin } from "@/server/admin/auth";
import {
  ingestDocument,
  IngestError,
} from "@/server/ingest/pipeline";
import { ALLOWED_EXTENSIONS } from "@/server/ingest/parse";
import { log } from "@/server/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET  /api/admin/documents — list documents with chunk counts
 * POST /api/admin/documents — upload + ingest (multipart form)
 */

const MetaSchema = z.object({
  title: z.string().min(1).max(300),
  category: z.enum([
    "platform_policy",
    "pricing",
    "booking",
    "interpreter_guide",
    "ethics",
    "glossary",
    "faq",
    "legal_terms",
    "other",
  ]),
  language: z.enum(["en", "bn", "ar"]),
  visibility: z.enum(["public", "internal"]).default("public"),
  version: z.coerce.number().int().min(1).default(1),
  effectiveDate: z.string().datetime().optional(),
  expiresAt: z.string().datetime().optional(),
  sourceUrl: z.string().url().max(500).optional(),
});

export async function GET(req: Request) {
  const denied = await requireAdmin(req);
  if (denied) return denied;

  const db = getDb();
  const documents = await db
    .select({
      id: schema.documents.id,
      title: schema.documents.title,
      category: schema.documents.category,
      language: schema.documents.language,
      visibility: schema.documents.visibility,
      version: schema.documents.version,
      status: schema.documents.status,
      supersedesId: schema.documents.supersedesId,
      contentHash: schema.documents.contentHash,
      effectiveDate: schema.documents.effectiveDate,
      expiresAt: schema.documents.expiresAt,
      errorMessage: schema.documents.errorMessage,
      createdAt: schema.documents.createdAt,
      chunkCount: sql<number>`(
        SELECT count(*)::int FROM chunks WHERE chunks.document_id = documents.id
      )`,
    })
    .from(schema.documents)
    .orderBy(desc(schema.documents.createdAt));

  return Response.json({ documents });
}

export async function POST(req: Request) {
  const denied = await requireAdmin(req);
  if (denied) return denied;

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return Response.json(
      { error: { code: "invalid_form", message: "Expected multipart/form-data", retryable: false } },
      { status: 400 },
    );
  }

  const file = form.get("file");
  if (!(file instanceof File)) {
    return Response.json(
      { error: { code: "missing_file", message: "File field is required", retryable: false } },
      { status: 400 },
    );
  }

  const fields: Record<string, string> = {};
  for (const key of [
    "title",
    "category",
    "language",
    "visibility",
    "version",
    "effectiveDate",
    "expiresAt",
    "sourceUrl",
  ]) {
    const v = form.get(key);
    if (typeof v === "string" && v !== "") fields[key] = v;
  }

  const parsedMeta = MetaSchema.safeParse(fields);
  if (!parsedMeta.success) {
    const issue = parsedMeta.error.issues[0];
    return Response.json(
      {
        error: {
          code: "invalid_metadata",
          message: `${issue?.path.join(".")}: ${issue?.message}`,
          retryable: false,
        },
      },
      { status: 400 },
    );
  }

  // extension pre-check for a friendly message before any DB work
  const name = file.name.toLowerCase();
  if (!ALLOWED_EXTENSIONS.some((e) => name.endsWith(e))) {
    return Response.json(
      {
        error: {
          code: "bad_extension",
          message: `Only ${ALLOWED_EXTENSIONS.join(", ")} files are allowed`,
          retryable: false,
        },
      },
      { status: 400 },
    );
  }
  if (file.size > 10 * 1024 * 1024) {
    return Response.json(
      { error: { code: "too_large", message: "File exceeds 10 MB", retryable: false } },
      { status: 413 },
    );
  }

  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const result = await ingestDocument(parsedMeta.data, {
      filename: file.name,
      mime: file.type,
      bytes,
    });
    log("admin.ingest", {
      documentId: result.documentId,
      status: result.status,
      chunkCount: result.chunkCount,
      deduped: result.deduped,
      title: parsedMeta.data.title,
    });
    return Response.json({ result }, { status: result.deduped ? 200 : 201 });
  } catch (err) {
    if (err instanceof IngestError) {
      return Response.json(
        { error: { code: "ingest_rejected", message: err.message, retryable: false } },
        { status: err.status },
      );
    }
    log("admin.ingest_error", {
      name: err instanceof Error ? err.name : "unknown",
    });
    return Response.json(
      { error: { code: "ingest_failed", message: "Ingestion failed", retryable: true } },
      { status: 500 },
    );
  }
}
