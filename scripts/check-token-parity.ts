#!/usr/bin/env node
/**
 * Is a knowledge rewrite token-neutral?
 *
 * Reformatting a knowledge entry moves the BM25 index, and "I only changed the
 * layout" is not a safety argument — it is the assumption that produced a
 * misroute from a 0.0004-score margin once already. The only thing that proves
 * a rewrite cannot move retrieval is that the INDEXED text tokenises to exactly
 * the same tokens.
 *
 * Only the flat form is indexed (`tokenizeText(e.answer)` in loader.ts), so this
 * compares the flat form of the entry as Git has it against the flat form of the
 * working tree, token by token, and fails loudly on any difference.
 *
 *   npx tsx scripts/check-token-parity.ts            # every changed entry
 *   npx tsx scripts/check-token-parity.ts glossary   # entries in one file
 *
 * Exit code 1 when anything drifts, so it can gate a commit.
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { tokenizeText } from "../src/server/assistant/knowledge/tokenize";
import { flattenBlock, structureBlock } from "../src/server/assistant/knowledge/loader";

const FILES = [
  "knowledge/services.md",
  "knowledge/glossary.md",
  "knowledge/faq.md",
  "knowledge/how-to-book.md",
  "knowledge/pricing-and-payment.md",
  "knowledge/about.md",
  "knowledge/languages.md",
  "knowledge/support-and-contact.md",
];

/**
 * Pull `## Heading` blocks out of a knowledge file and return heading -> body.
 *
 * Deliberately a second, tiny parser rather than importing the loader's: the
 * loader resolves registry tokens, strips [TODO] markers and applies
 * fallbacks — all of which would make the two sides of the comparison differ for
 * reasons unrelated to the rewrite being checked.
 */
function blocks(text: string): Map<string, string> {
  const out = new Map<string, string>();
  const parts = text.split(/^## /m).slice(1);
  for (const part of parts) {
    const nl = part.indexOf("\n");
    const heading = part.slice(0, nl).trim();
    /* the answer body ends where the metadata bullets begin */
    const body = part
      .slice(nl + 1)
      .split(/^- (?:keywords|sample questions|status|reviewer|reviewed_at|source_note|translations):/m)[0]!;
    out.set(heading, body);
  }
  return out;
}

function gitVersion(file: string): string | null {
  try {
    return execFileSync("git", ["show", `HEAD:${file}`], { encoding: "utf8" });
  } catch {
    return null;
  }
}

const only = process.argv[2];
let failures = 0;
let checked = 0;

for (const file of FILES) {
  if (only && !file.includes(only)) continue;
  const before = gitVersion(file);
  if (before === null) continue;
  const after = readFileSync(file, "utf8");
  if (before === after) continue;

  const oldBlocks = blocks(before);
  const newBlocks = blocks(after);

  for (const [heading, newBody] of newBlocks) {
    const oldBody = oldBlocks.get(heading);
    if (oldBody === undefined) {
      console.log(`ADDED   ${file} :: ${heading}  (new entry — no baseline)`);
      continue;
    }
    if (oldBody === newBody) continue;

    const oldFlat = flattenBlock(structureBlock(oldBody.split("\n")));
    const newFlat = flattenBlock(structureBlock(newBody.split("\n")));
    const a = tokenizeText(oldFlat);
    const b = tokenizeText(newFlat);

    const count = (xs: string[]) => {
      const m = new Map<string, number>();
      for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
      return m;
    };
    const ca = count(a);
    const cb = count(b);
    const diffs: string[] = [];
    for (const t of new Set([...ca.keys(), ...cb.keys()])) {
      const x = ca.get(t) ?? 0;
      const y = cb.get(t) ?? 0;
      if (x !== y) diffs.push(`${t} ${x}->${y}`);
    }

    checked += 1;
    if (diffs.length === 0) {
      console.log(`OK      ${file} :: ${heading}  (${a.length} tokens, identical)`);
    } else {
      failures += 1;
      console.log(`DRIFT   ${file} :: ${heading}  (${a.length} -> ${b.length} tokens)`);
      console.log(`        ${diffs.join(", ")}`);
    }
  }
}

console.log(
  failures === 0
    ? `\ntoken parity: ${checked} rewritten entr${checked === 1 ? "y" : "ies"} identical`
    : `\ntoken parity: ${failures} entr${failures === 1 ? "y" : "ies"} DRIFTED — retrieval can move`,
);
process.exit(failures === 0 ? 0 : 1);
