import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { log } from "@/server/lib/logger";
import { parseFile } from "@/server/ingest/parse";
import {
  analyzeSightTranslation,
  exportReady,
  loadApprovedGlossary,
  type SightTranslation,
} from "@/server/workspaces/sight-translation";

/**
 * POST /api/sight-translate
 *
 * Two content types, both stateless — nothing is stored, so nothing can leak:
 *
 *   application/json          { text, signOffs? }         pasted document
 *   multipart/form-data       { file }                    .txt / .pdf upload
 *
 * The response is the segmented, glossary-locked, risk-flagged document. The
 * route never writes prose: it calls `analyzeSightTranslation`, which is pure.
 * Origin and CSRF are already enforced for every state-changing request by
 * src/middleware.ts, so this handler adds no second, weaker policy.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BodySchema = z.object({
  text: z.string().min(1).max(200_000),
  /** clause id -> the reviewer who signed that clause off */
  signOffs: z
    .record(z.string(), z.object({ name: z.string().max(120), at: z.string().max(40) }))
    .optional(),
});

const MAX_BYTES = 8 * 1024 * 1024;

let glossaryCache: ReturnType<typeof loadApprovedGlossary> | null = null;
function glossary(): ReturnType<typeof loadApprovedGlossary> {
  if (glossaryCache) return glossaryCache;
  try {
    const md = readFileSync(path.join(process.cwd(), "knowledge", "glossary.md"), "utf8");
    glossaryCache = loadApprovedGlossary(md);
  } catch (err) {
    /* The glossary is the only place an approved term can come from. Without
     * it the tool still segments and flags, but it locks nothing — and says so
     * rather than inventing a term. */
    log("sight_translate.glossary_missing", {
      message: err instanceof Error ? err.message : "unknown",
    });
    glossaryCache = [];
  }
  return glossaryCache;
}

function respond(doc: SightTranslation, signOffs: Record<string, { name: string }> = {}) {
  const readiness = exportReady(
    doc,
    Object.fromEntries(
      Object.entries(signOffs).map(([k, v]) => [k, { name: v.name, at: new Date().toISOString() }]),
    ) as Record<string, { name: string; at: string }>,
  );
  return Response.json({ ok: true, document: doc, export: readiness });
}

export async function POST(req: Request) {
  const requestId = crypto.randomUUID();
  const type = req.headers.get("content-type") ?? "";

  try {
    if (type.includes("multipart/form-data")) {
      const form = await req.formData();
      const file = form.get("file");
      if (!(file instanceof File)) {
        return Response.json(
          { error: { code: "no_file", message: "Attach a .txt or .pdf file.", retryable: false } },
          { status: 400 },
        );
      }
      const ext = (file.name.split(".").pop() ?? "").toLowerCase();
      if (!["txt", "pdf", "md"].includes(ext)) {
        return Response.json(
          {
            error: {
              code: "unsupported_type",
              message: "Only .txt and .pdf are accepted here (a .docx can be pasted instead).",
              retryable: false,
            },
          },
          { status: 415 },
        );
      }
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (bytes.byteLength > MAX_BYTES) {
        return Response.json(
          { error: { code: "too_large", message: "That file is over 8 MB.", retryable: false } },
          { status: 413 },
        );
      }
      const parsed = await parseFile(file.name, file.type, bytes);
      if (parsed.error || !parsed.text.trim()) {
        return Response.json(
          {
            error: {
              code: "unreadable",
              message:
                parsed.error ??
                "No text could be read from that file. A scanned page needs OCR, which this tool does not do.",
              retryable: false,
            },
          },
          { status: 422 },
        );
      }
      const doc = analyzeSightTranslation(parsed.text, { glossary: glossary() });
      log("sight_translate.parsed", {
        requestId,
        format: parsed.format,
        clauses: doc.stats.clauses,
        riskClauses: doc.stats.riskClauses,
      });
      return respond(doc);
    }

    let body: z.infer<typeof BodySchema>;
    try {
      const parsed = BodySchema.safeParse(await req.json());
      if (!parsed.success) {
        const tooBig = parsed.error.issues.some((i) => i.code === "too_big");
        return Response.json(
          {
            error: {
              code: tooBig ? "too_large" : "invalid_request",
              message: tooBig
                ? "That document is over the 200,000 character limit."
                : "Paste the form text as { text }.",
              retryable: false,
            },
          },
          { status: tooBig ? 413 : 400 },
        );
      }
      body = parsed.data;
    } catch {
      return Response.json(
        { error: { code: "invalid_json", message: "Invalid JSON body", retryable: false } },
        { status: 400 },
      );
    }

    const doc = analyzeSightTranslation(body.text, { glossary: glossary() });
    return respond(doc, body.signOffs ?? {});
  } catch (err) {
    log("sight_translate.failed", {
      requestId,
      message: err instanceof Error ? err.message : "unknown",
    });
    return Response.json(
      { error: { code: "internal", message: "That didn't work on my side.", retryable: true } },
      { status: 500 },
    );
  }
}
