import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { log } from "@/server/lib/logger";
import {
  EMPTY_NOTES,
  mergeNotes,
  notesToText,
  type LiveNotes,
} from "@/server/workspaces/live-notes";

/**
 * POST /api/notes/extract
 *
 * The live-notes sidebar's endpoint. Two shapes, one deterministic extractor:
 *
 *   { text }                  the whole note so far (paste, or a reconnect)
 *   { text, previous, append: true }
 *                             only the new lines, merged into what is on screen
 *
 * The second shape is what the browser uses on every recognition result: the
 * recogniser repeats interim text and a reconnect replays, so the merge is
 * idempotent — the same line twice changes nothing.
 *
 * This route is the one place in the app where "live" really means live: the
 * extractor is pure and incremental, and the budget is a stated 20 ms. The
 * response carries `tookMs` so the claim is checkable rather than asserted.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const NoteSchema = z.object({
  medications: z.array(z.any()).max(500),
  numbers: z.array(z.any()).max(500),
  allergies: z.array(z.any()).max(500),
  verify: z.array(z.any()).max(500),
});

const BodySchema = z.object({
  text: z.string().min(0).max(200_000),
  /** the notes already rendered, when `append` is set */
  previous: NoteSchema.optional(),
  append: z.boolean().optional(),
  /** pass the exported copy instead of recomputing it on the client */
  wantText: z.boolean().optional(),
});

let drugNames: string[] | null = null;
/**
 * `data/drug_names.yaml` when it is there — the same list the safety layer uses
 * to recognise a medicine. Every entry in it is `reviewed: false`, so it is a
 * recognition aid and nothing more: the extractor attaches a dose to a name,
 * it never decides what the name means.
 */
function loadDrugNames(): string[] | undefined {
  if (drugNames) return drugNames.length > 0 ? drugNames : undefined;
  try {
    const yaml = readFileSync(path.join(process.cwd(), "data", "drug_names.yaml"), "utf8");
    const names: string[] = [];
    for (const line of yaml.split(/\n/)) {
      const generic = line.match(/^\s*-\s*generic:\s*([A-Za-z][A-Za-z -]+)\s*$/);
      if (generic) {
        names.push(generic[1]!.trim());
        continue;
      }
      const aliases = line.match(/^\s*aliases:\s*\[(.*)\]\s*$/);
      if (aliases) {
        for (const alias of aliases[1]!.split(",")) {
          const a = alias.trim().replace(/^['"]|['"]$/g, "");
          if (a) names.push(a);
        }
      }
    }
    drugNames = names;
  } catch {
    drugNames = [];
  }
  return drugNames.length > 0 ? drugNames : undefined;
}

export async function POST(req: Request) {
  const started = Date.now();
  const requestId = crypto.randomUUID();
  let body: z.infer<typeof BodySchema>;
  try {
    const parsed = BodySchema.safeParse(await req.json());
    if (!parsed.success) {
      return Response.json(
        { error: { code: "invalid_request", message: "Send { text }.", retryable: false } },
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

  try {
    const names = loadDrugNames();
    const base: LiveNotes =
      body.append && body.previous
        ? (body.previous as LiveNotes)
        : EMPTY_NOTES;
    const notes = mergeNotes(base, body.text, { drugNames: names });
    const tookMs = Date.now() - started;
    log("notes.extract", {
      requestId,
      append: Boolean(body.append),
      chars: body.text.length,
      tookMs,
      medications: notes.medications.length,
      verify: notes.verify.length,
    });
    return Response.json({
      ok: true,
      notes,
      tookMs,
      ...(body.wantText ? { text: notesToText(notes) } : {}),
    });
  } catch (err) {
    log("notes.extract.failed", {
      requestId,
      message: err instanceof Error ? err.message : "unknown",
    });
    return Response.json(
      { error: { code: "internal", message: "That didn't work on my side.", retryable: true } },
      { status: 500 },
    );
  }
}
