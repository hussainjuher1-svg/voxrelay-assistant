import { requireAdmin } from "@/server/admin/auth";
import { reindexDocument, IngestError } from "@/server/ingest/pipeline";
import { log } from "@/server/lib/logger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/admin/documents/:id/reindex — re-embed chunks, then activate (§9). */
export async function POST(
  req: Request,
  ctx: { params: Promise<{ id: string }> },
) {
  const denied = await requireAdmin(req);
  if (denied) return denied;
  const { id } = await ctx.params;

  try {
    const result = await reindexDocument(id);
    log("admin.reindex", { documentId: id, ...result });
    return Response.json({ result });
  } catch (err) {
    if (err instanceof IngestError) {
      return Response.json(
        { error: { code: "not_found", message: err.message, retryable: false } },
        { status: err.status },
      );
    }
    return Response.json(
      { error: { code: "reindex_failed", message: "Re-index failed", retryable: true } },
      { status: 500 },
    );
  }
}
