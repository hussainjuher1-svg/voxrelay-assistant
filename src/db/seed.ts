import "dotenv/config";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { ingestDocument } from "../server/ingest/pipeline";
import type { IngestMetadata } from "../server/ingest/pipeline";

/**
 * Seed 11 SAMPLE documents through the real ingestion pipeline (§20).
 * Idempotent: identical content dedupes by content_hash — safe to re-run.
 *
 *   npm run db:seed
 */

type RegistryEntry = {
  id: string;
  file: string;
  title: string;
  category: IngestMetadata["category"];
  language: string;
  visibility: IngestMetadata["visibility"];
  version: number;
  phase: string | null;
  source: string;
  license: string;
};

async function main() {
  const registryPath = path.join(
    process.cwd(),
    "sources",
    "source-registry.json",
  );
  const registry = JSON.parse(await readFile(registryPath, "utf8")) as {
    entries: RegistryEntry[];
  };

  let active = 0;
  let deduped = 0;
  let failed = 0;

  for (const entry of registry.entries) {
    const abs = path.join(process.cwd(), entry.file);
    const bytes = new Uint8Array(await readFile(abs));
    const result = await ingestDocument(
      {
        title: entry.title,
        category: entry.category,
        language: entry.language,
        visibility: entry.visibility,
        version: entry.version,
      },
      { filename: path.basename(entry.file), mime: "text/markdown", bytes },
    );

    const label = `${entry.id} (${entry.file})`;
    if (result.deduped) {
      deduped += 1;
      console.log(`  = ${label}: already present (content_hash match)`);
    } else if (result.status === "active") {
      active += 1;
      console.log(
        `  + ${label}: active, ${result.chunkCount} chunk(s)${result.supersededId ? `, superseded ${result.supersededId}` : ""}`,
      );
    } else {
      failed += 1;
      console.log(`  ! ${label}: FAILED — ${result.errorMessage}`);
    }
  }

  console.log(
    `\nSeed complete: ${active} ingested, ${deduped} deduped, ${failed} failed (of ${registry.entries.length}).`,
  );
  if (failed > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error("Seed crashed:", err);
  process.exit(1);
});
