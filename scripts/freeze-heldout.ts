/**
 * R5 — freeze the held-out sets.
 *
 *   tsx scripts/freeze-heldout.ts            # verify (CI): exit 1 on any change
 *   tsx scripts/freeze-heldout.ts --write    # record the current files (once)
 *   tsx scripts/freeze-heldout.ts --force    # deliberate, documented change
 *
 * `evals/heldout/*.jsonl` are the only inputs whose value comes from never being
 * touched: they were written before the fixes and measure generalisation, not
 * memorisation. A checksum file makes an accidental edit (or a well-meant
 * "just one more example") impossible to miss — including in a review that is
 * skimming a large diff.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const DIR = path.join(process.cwd(), "evals", "heldout");
const MANIFEST = path.join(DIR, "FROZEN.sha256");
const write = process.argv.includes("--write") || process.argv.includes("--force");
const force = process.argv.includes("--force");

function hash(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function current(): Array<{ file: string; sha: string; bytes: number }> {
  return readdirSync(DIR)
    .filter((f) => f.endsWith(".jsonl"))
    .sort()
    .map((f) => ({
      file: f,
      sha: hash(path.join(DIR, f)),
      bytes: readFileSync(path.join(DIR, f)).length,
    }));
}

const now = current();

if (write) {
  if (existsSync(MANIFEST) && !force) {
    const before = readFileSync(MANIFEST, "utf8");
    const after = now.map((r) => `${r.sha}  ${r.file}`).join("\n") + "\n";
    if (before !== after) {
      console.error(
        "freeze-heldout: the held-out files do not match FROZEN.sha256.\n" +
          "A frozen set may not be edited. If this is a deliberate, documented\n" +
          "re-freeze, run with --force and explain it in the commit message.",
      );
      process.exit(1);
    }
  }
  writeFileSync(MANIFEST, now.map((r) => `${r.sha}  ${r.file}`).join("\n") + "\n");
  console.log(`froze ${now.length} files → evals/heldout/FROZEN.sha256`);
  for (const r of now) console.log(`  ${r.sha.slice(0, 12)}  ${r.file}  (${r.bytes} B)`);
  process.exit(0);
}

import { verifyFrozen } from "./lib/frozen";

const check = verifyFrozen();
if (!check.ok) {
  console.error(`freeze-heldout: ${check.message}`);
  process.exit(1);
}
console.log(`held-out frozen and unchanged — ${check.files} files, sha256 verified`);
