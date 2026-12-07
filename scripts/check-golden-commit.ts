/**
 * R5 — a golden may not change in the same commit as the code it snapshots.
 *
 *   tsx scripts/check-golden-commit.ts            # checks the staged set (pre-commit)
 *   tsx scripts/check-golden-commit.ts --range HEAD~1        # one commit
 *   tsx scripts/check-golden-commit.ts --range A..B          # CI: a whole push
 *
 * Why: a golden that is re-baselined next to the change it should be catching
 * is not a test, it is a rubber stamp — the exact failure the R0 audit found
 * ("2 golden files were re-baselined in the same commits that changed replies").
 * Re-baselining is allowed; it just has to stand alone, in a commit whose
 * message says why the new reply is better.
 */
import { execSync } from "node:child_process";

const rangeIdx = process.argv.indexOf("--range");
const range = rangeIdx >= 0 ? process.argv[rangeIdx + 1] : null;

function git(cmd: string): string {
  return execSync(`git ${cmd}`, { encoding: "utf8" }).trim();
}

const changed = (
  range
    ? range.includes("..")
      ? git(`diff --name-only ${range}`)
      : git(`diff --name-only ${range} HEAD`)
    : git("diff --cached --name-only")
)
  .split("\n")
  .filter(Boolean);

const goldens = changed.filter((f) => f.startsWith("evals/golden/"));
const source = changed.filter(
  (f) => f.startsWith("src/") || f.startsWith("scripts/") || f.startsWith("tests/"),
);

if (goldens.length === 0) {
  console.log("golden-commit check: no golden files touched — ok");
  process.exit(0);
}

if (source.length === 0) {
  /* a lonely golden commit: require the message to explain itself */
  const message = range ? git(`log -1 --pretty=%B ${range.includes("..") ? range.split("..").pop()!.trim() || "HEAD" : "HEAD"}`) : "";
  if (message && !/golden/i.test(message)) {
    console.error(
      "golden-commit check: FAILED — a golden changed alone, but the commit message does not mention it (say why the new reply is better)",
    );
    process.exit(1);
  }
  console.log(`golden-commit check: ${goldens.length} golden file(s) changed alone — ok`);
  process.exit(0);
}

console.error(
  [
    "golden-commit check: FAILED — golden files and source changed in the same commit.",
    "",
    "  goldens:",
    ...goldens.map((f) => `    ${f}`),
    "  source:",
    ...source.slice(0, 10).map((f) => `    ${f}`),
    "",
    "Split it: commit the behaviour change first (goldens will fail, that is the",
    "point), then re-baseline with `npm run goldens:update` and a message that",
    "says why the new reply is better.",
  ].join("\n"),
);
process.exit(1);
