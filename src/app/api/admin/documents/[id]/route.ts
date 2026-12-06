import { z } from "zod";
import { eq } from "drizzle-orm";
import { getDb, schema } from "@/db";
import { requireAdmin } from "@/server/admin/auth";
import { log } from "@/server/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** PATCH /api/admin/documents/:id — metadata / manual publish */
/** DELETE /api/admin/documents/:id — remove document (chunks cascade) */

const PatchSchema = z
  .object({
    title: z.string().min(1).max(300).optional(),
    visibility: z.enum(["public", "internal"]).optional(),
    effectiveDate: z.string().datetime().nullable().optional(),
    expiresAt: z.string().datetime().nullable().optional(),
    status: z.enum(["draft", "active"]).optional(),
  })
  .strict();

export async function PATCH(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const { id } = await ctx.params;

  let body: z.infer<typeof PatchSchema>;
  try {
    const parsed = PatchSchema.safeParse(await req.json());
    if (!parsed.success) {
      return Response.json(
        { error: { code: "invalid_request", message: parsed.error.issues[0]?.message ?? "Invalid patch", retryable: false } },
        { status: 400 },
      );
    }
    body = parsed.data;
  } catch {
    return Response.json(
      { error: { code: "invalid_json", message: "Invalid JSON body", retryable: false } },
      { status: 400 },
    );
  }

  const db = getDb();
  const [existing] = await db
    .select({ id: schema.documents.id, status: schema.documents.status })
    .from(schema.documents)
    .where(eq(schema.documents.id, id))
    .limit(1);
  if (!existing) {
    return Response.json(
      { error: { code: "not_found", message: "Document not found", retryable: false } },
      { status: 404 },
    );
  }

  // Manual publish: only draft -> active (a failed doc must be re-indexed).
  if (body.status === "active" && existing.status !== "draft") {
    return Response.json(
      {
        error: {
          code: "invalid_transition",
          message: `Cannot manually activate a ${existing.status} document (use re-index)`,
          retryable: false,
        },
      },
      { status: 409 },
    );
  }

  const updates: Partial<typeof schema.documents.$inferInsert> = {};
  if (body.title !== undefined) updates.title = body.title;
  if (body.visibility !== undefined) updates.visibility = body.visibility;
  if (body.effectiveDate !== undefined)
    updates.effectiveDate = body.effectiveDate ? new Date(body.effectiveDate) : null;
  if (body.expiresAt !== undefined)
    updates.expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
  if (body.status !== undefined) updates.status = body.status;

  const [row] = await db
    .update(schema.documents)
    .set(updates)
    .where(eq(schema.documents.id, id))
    .returning({ id: schema.documents.id });
  log("admin.document_patch", { documentId: id, fields: Object.keys(updates) });
  return Response.json({ id: row?.id });
}

export async function DELETE(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const { id } = await ctx.params;

  const db = getDb();
  try {
    const deleted = await db
      .delete(schema.documents)
      .where(eq(schema.documents.id, id))
      .returning({ id: schema.documents.id });
    if (deleted.length === 0) {
      return Response.json(
        { error: { code: "not_found", message: "Document not found", retryable: false } },
        { status: 404 },
      );
    }
    log("admin.document_delete", { documentId: id });
    return Response.json({ ok: true, id });
  } catch {
    return Response.json(
      { error: { code: "delete_failed", message: "Delete failed", retryable: true } },
      { status: 500 },
    );
  }
}
