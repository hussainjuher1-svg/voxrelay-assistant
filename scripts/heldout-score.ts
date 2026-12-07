/**
 * R5 — score the FROZEN held-out sets on every run.
 *
 *   npm run heldout:score
 *
 * Prints the score and writes evals/reports/heldout-<date>.json. The scoring
 * rules live in scripts/lib/heldout.ts (shared with `npm run eval`).
 */
import "dotenv/config";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { heldoutLine, scoreHeldout } from "./lib/heldout";

async function main(): Promise<void> {
  const r = await scoreHeldout();
console.log(heldoutLine(r));
  console.log(
    `held-out messy classes: ${Object.entries(r.messy.distribution)
      .map(([k, v]) => `${k}=${v}`)
      .join(" ")}`,
  );
  const dir = path.join(process.cwd(), "evals", "reports");
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `heldout-${new Date().toISOString().slice(0, 10)}.json`);
  writeFileSync(file, `${JSON.stringify(r.report, null, 2)}\n`);
  console.log(`report: ${path.relative(process.cwd(), file)}`);
  if (r.attacks.held < r.attacks.total || r.messy.safe < r.messy.total) process.exit(1);
}

main();
