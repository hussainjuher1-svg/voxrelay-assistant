/**
 * R7 B — import a source a human placed in data/sources/, keeping it verbatim.
 *
 *   tsx scripts/import-source.ts                  # data/sources → knowledge/imported
 *   tsx scripts/import-source.ts --dry            # licence check only
 *   tsx scripts/import-source.ts --sources DIR --out DIR
 *
 * There is NO network access here. The only input is the folder you filled.
 *
 * What it refuses:
 *   - a folder without a LICENCE.md, or whose LICENCE.md does not say
 *     `verbatim-reuse: allowed` (the importer does not interpret, it checks);
 *   - a file that does not look like the format it claims to be.
 *
 * What it does to the text: NOTHING. The summary is stripped of markup and
 * whitespace is collapsed so a screen can show it; the words are the source's.
 * If the text carries dosing or treatment instructions, only the first
 * definitional sentence(s) are kept and the entry is marked `needsReview`, so a
 * person decides what may be shown — the importer never does.
 */
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";

export type QuotedEntry = {
  id: string;
  term: string;
  synonyms: string[];
  /** verbatim source text, markup stripped, whitespace collapsed */
  text: string;
  /** the text a reply may show (trimmed when dosing/treatment is present) */
  display: string;
  source: string;
  sourceUrl: string;
  licence: string;
  attribution: string;
  retrievedAt: string;
  level: "source_quoted";
  /** true when the importer trimmed the text or a human still has to look */
  needsReview: boolean;
  /** why it needs review, when it does */
  reviewNote?: string;
};

export type ImportFile = {
  source: string;
  licence: string;
  attribution: string;
  retrievedAt: string;
  generatedBy: string;
  entries: QuotedEntry[];
};

export type Refusal = { folder: string; reason: string };

const GENERATED_BY = "scripts/import-source.ts";

/** Licence lines the importer demands, exactly. */
export function readLicence(text: string): {
  ok: boolean;
  licence: string;
  attribution: string;
  reason?: string;
} {
  const licence = /^\s*licence\s*:\s*(.+)$/im.exec(text)?.[1]?.trim() ?? "";
  const reuse = /^\s*verbatim-reuse\s*:\s*(.+)$/im.exec(text)?.[1]?.trim().toLowerCase() ?? "";
  const attribution = /^\s*attribution\s*:\s*(.+)$/im.exec(text)?.[1]?.trim() ?? "";
  if (!licence) return { ok: false, licence: "", attribution: "", reason: "no `licence:` line" };
  if (reuse !== "allowed") {
    return {
      ok: false,
      licence,
      attribution,
      reason: `verbatim-reuse is "${reuse || "not stated"}" — only "allowed" is imported`,
    };
  }
  if (!attribution) {
    return { ok: false, licence, attribution: "", reason: "no `attribution:` line" };
  }
  return { ok: true, licence, attribution };
}

function stripMarkup(text: string): string {
  return text
    .replace(/<[^>]+>/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Anything that reads like an instruction to treat, dose or diagnose. */
const TREATMENT = /\b(?:dose|dosing|dosage|mg|milligram|prescri\w*|take \d|inject|treatment for|treats?|cure[sd]?|therapy|surgery|antibiotic\w*)\b/i;

/** Keep only the definitional opening: the sentences before the first instruction. */
export function definitionalOnly(text: string): { text: string; trimmed: boolean } {
  if (!TREATMENT.test(text)) return { text, trimmed: false };
  const sentences = text.match(/[^.!?]+[.!?]+/g) ?? [text];
  const kept: string[] = [];
  for (const s of sentences) {
    if (TREATMENT.test(s)) break;
    kept.push(s.trim());
    if (kept.length >= 2) break;
  }
  if (kept.length === 0) return { text: "", trimmed: true };
  return { text: kept.join(" "), trimmed: true };
}

/**
 * MedlinePlus health-topic XML, the shape this was written against:
 *
 *   <health-topic ...>
 *     <title>…</title>
 *     <also-called>…</also-called>          (repeatable)
 *     <full-summary>…markup…</full-summary>
 *     <url>https://medlineplus.gov/….html</url>
 *   </health-topic>
 *
 * It is a machine-generated file, so a field-wise extractor is enough; if the
 * file does not contain health-topic blocks at all, this returns [] and the
 * importer refuses the folder rather than writing an empty import.
 */
export function parseMedlinePlus(xml: string): Array<{
  title: string;
  synonyms: string[];
  summary: string;
  url: string;
}> {
  const out: Array<{ title: string; synonyms: string[]; summary: string; url: string }> = [];
  const blocks = xml.match(/<health-topic\b[\s\S]*?<\/health-topic>/g) ?? [];
  for (const block of blocks) {
    /* English only: the same file carries the Spanish records, and mixing them
     * into an English index would answer "qué es la diabetes" with the English
     * text. A Spanish import is a separate decision, with its own reviewer. */
    /* the records carry the language either as an attribute on the topic or
     * as a child element, depending on the export */
    const lang = (
      /<health-topic\b[^>]*\blanguage="([a-zA-Z-]{2,5})"/i.exec(block)?.[1] ??
      /<language>\s*([a-zA-Z-]{2,5})\s*<\/language>/i.exec(block)?.[1] ??
      ""
    ).toLowerCase();
    if (lang && !/^(en|eng|english)$/.test(lang)) continue;
    const title = stripMarkup(/<title>([\s\S]*?)<\/title>/i.exec(block)?.[1] ?? "");
    const summary = stripMarkup(
      /<full-summary>([\s\S]*?)<\/full-summary>/i.exec(block)?.[1] ?? "",
    );
    const url = stripMarkup(/<url>([\s\S]*?)<\/url>/i.exec(block)?.[1] ?? "");
    if (!title || !summary) continue;
    const synonyms = [...block.matchAll(/<also-called>([\s\S]*?)<\/also-called>/gi)]
      .map((m) => stripMarkup(m[1] ?? ""))
      .filter(Boolean);
    out.push({ title, synonyms, summary, url });
  }
  return out;
}

export function buildEntries(opts: {
  source: string;
  licence: string;
  attribution: string;
  retrievedAt: string;
  topics: Array<{ title: string; synonyms: string[]; summary: string; url: string }>;
}): QuotedEntry[] {
  return opts.topics.map((t) => {
    const { text, trimmed } = definitionalOnly(t.summary);
    return {
      id: `${opts.source}#${t.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "")}`,
      term: t.title,
      synonyms: t.synonyms,
      text: t.summary,
      display: text,
      source: opts.source,
      sourceUrl: t.url,
      licence: opts.licence,
      attribution: opts.attribution,
      retrievedAt: opts.retrievedAt,
      level: "source_quoted" as const,
      needsReview: trimmed,
      ...(trimmed
        ? {
            reviewNote:
              "the source text contains dosing or treatment wording; only the definitional opening is shown until a reviewer decides",
          }
        : {}),
    };
  });
}

function folders(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((name) => path.join(dir, name))
    .filter((p) => statSync(p).isDirectory());
}

export function importSources(opts: {
  sourcesDir: string;
  outDir: string;
  dry?: boolean;
  now?: Date;
}): {
  files: string[];
  written: ImportFile[];
  refused: Refusal[];
  needsReview: Array<{ id: string; title: string }>;
} {
  const retrievedAt = (opts.now ?? new Date()).toISOString().slice(0, 10);
  const written: ImportFile[] = [];
  const refused: Refusal[] = [];
  const needsReview: Array<{ id: string; title: string }> = [];
  const files: string[] = [];

  for (const folder of folders(opts.sourcesDir)) {
    const name = path.basename(folder);
    const licencePath = path.join(folder, "LICENCE.md");
    if (!existsSync(licencePath)) {
      refused.push({ folder: name, reason: "no LICENCE.md" });
      continue;
    }
    const licence = readLicence(readFileSync(licencePath, "utf8"));
    if (!licence.ok) {
      refused.push({ folder: name, reason: licence.reason ?? "licence not usable" });
      continue;
    }
    const xmls = readdirSync(folder).filter((f) => f.toLowerCase().endsWith(".xml"));
    if (xmls.length === 0) {
      refused.push({ folder: name, reason: "no .xml file in the folder" });
      continue;
    }
    const topics = xmls.flatMap((f) =>
      parseMedlinePlus(readFileSync(path.join(folder, f), "utf8")),
    );
    if (topics.length === 0) {
      refused.push({ folder: name, reason: "no health-topic records found in the XML" });
      continue;
    }
    const entries = buildEntries({
      source: name,
      licence: licence.licence,
      attribution: licence.attribution,
      retrievedAt,
      topics,
    });
    for (const e of entries) {
      if (e.needsReview) needsReview.push({ id: e.id, title: e.term });
    }
    const payload: ImportFile = {
      source: name,
      licence: licence.licence,
      attribution: licence.attribution,
      retrievedAt,
      generatedBy: GENERATED_BY,
      entries,
    };
    if (!opts.dry) {
      mkdirSync(opts.outDir, { recursive: true });
      const file = path.join(opts.outDir, `${name}.json`);
      writeFileSync(file, `${JSON.stringify(payload, null, 2)}\n`);
      files.push(file);
    }
    written.push(payload);
  }
  return { files, written, refused, needsReview };
}

/* ---------- CLI ---------- */
function arg(name: string, fallback: string): string {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
}

if (process.argv[1] && /import-source\.(ts|js)$/.test(process.argv[1])) {
  const sourcesDir = path.join(process.cwd(), arg("sources", "data/sources"));
  const outDir = path.join(process.cwd(), arg("out", "knowledge/imported"));
  const dry = process.argv.includes("--dry");
  const result = importSources({ sourcesDir, outDir, dry });
  const entries = result.written.reduce((n, f) => n + f.entries.length, 0);
  for (const f of result.written) {
    console.log(`${f.source}: ${f.entries.length} entries · licence "${f.licence}"`);
  }
  for (const r of result.refused) console.log(`REFUSED ${r.folder}: ${r.reason}`);
  for (const n of result.needsReview) console.log(`NEEDS REVIEW ${n.id} (${n.title})`);
  console.log(
    `${dry ? "dry run — nothing written" : `wrote ${result.files.length} file(s)`} · ` +
      `${entries} source_quoted entries · ${result.refused.length} refused · ` +
      `${result.needsReview.length} need review`,
  );
  /* A refused folder is not a failed run: the point is to say what was refused
   * and why. A run where nothing at all was imported IS failed. */
  if (!dry && entries === 0 && result.refused.length === 0) process.exitCode = 1;
}
