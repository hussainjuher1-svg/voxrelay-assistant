/**
 * Phase 6: versions for the health check.
 *
 * Everything here is computed from files in the repo — no network, no clock
 * beyond uptime — so two deployments can be compared exactly and a knowledge
 * change is visible the moment it lands.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import { getKnowledge } from "./knowledge/loader";

export const KNOWLEDGE_DIR = path.join(process.cwd(), "knowledge");
export const DATA_DIR = path.join(process.cwd(), "data");

/** sha256 of a file, or null when it is not present. */
function fileHash(file: string): string | null {
  if (!existsSync(file)) return null;
  return createHash("sha256").update(readFileSync(file)).digest("hex").slice(0, 16);
}

/** Package version + the knowledge/data fingerprints. */
export function engineVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(path.join(process.cwd(), "package.json"), "utf8"),
    ) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/**
 * One hash over every knowledge entry, in file order. Changing a word in any
 * answer changes the version, which is what makes "did the index ship?" a
 * question with a one-line answer.
 */
export function knowledgeIndexVersion(): {
  version: string;
  entries: number;
  files: number;
} {
  const knowledge = getKnowledge();
  const h = createHash("sha256");
  for (const e of knowledge.entries) {
    h.update(`${e.id}\u0000${e.title}\u0000${e.answer}\u0000`);
  }
  return {
    version: h.digest("hex").slice(0, 16),
    entries: knowledge.entries.length,
    files: knowledge.files.length,
  };
}

export type DataFileVersion = {
  file: string;
  sha256: string | null;
  /** number of records the file defines, when it is countable */
  records: number | null;
  updatedAt: string | null;
};

/** Version + record count for every data file the engine depends on. */
export function dataFileVersions(): DataFileVersion[] {
  const files: Array<[string, string]> = [
    ["data/languages.yaml", "languages"],
    ["data/drug_names.yaml", "drugs"],
    ["src/server/assistant/rules/intents", "intents"],
  ];
  const out: DataFileVersion[] = [];
  for (const [rel, kind] of files) {
    const abs = path.join(process.cwd(), rel);
    if (!existsSync(abs)) {
      out.push({ file: rel, sha256: null, records: null, updatedAt: null });
      continue;
    }
    const stat = statSync(abs);
    let records: number | null = null;
    try {
      if (kind === "intents") {
        records = readdirSync(abs).filter((f) => f.endsWith(".yaml")).length;
      } else if (stat.isFile()) {
        const text = readFileSync(abs, "utf8");
        records = (text.match(/^\s*-\s+(?:code|name|drug|generic)\s*:/gm) ?? []).length ||
          (text.match(/^\s*-\s+/gm) ?? []).length;
      }
    } catch {
      records = null;
    }
    out.push({
      file: rel,
      sha256: stat.isFile() ? fileHash(abs) : fileHashTree(abs),
      records,
      updatedAt: stat.mtime.toISOString(),
    });
  }
  return out;
}

/** Stable hash over a directory of files (name + content). */
function fileHashTree(dir: string): string | null {
  const h = createHash("sha256");
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".yaml")).sort()) {
    h.update(f);
    h.update(readFileSync(path.join(dir, f)));
  }
  return h.digest("hex").slice(0, 16);
}
