/**
 * R3 step 4a — review sheets for a medical interpreter or linguist.
 *
 * 200 topics per sheet, sorted by how many bank questions ask about the topic,
 * so the reviewer spends their first hour on the terms that matter most.
 *
 * Columns, exactly as specified:
 *   topic, draft, reviewer_decision, corrected_text, translation_bn, translation_ar
 *
 * Everything a reviewer must not have to think about is pre-filled and locked:
 * the draft carries all six template fields with their provenance, and any
 * field the repo could not supply says [NEEDS EXPERT] in capitals.
 * Translations are left EMPTY on purpose — R3 does not produce translations.
 *
 *   npm run review:sheets            # writes knowledge/review-sheets/
 *   npm run review:sheets -- --size=100
 */
import "dotenv/config";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { buildDrafts, draftCell, NEEDS_EXPERT } from "./topics-draft";
import { toCsv } from "./topics-build";

const DIR = path.join(process.cwd(), "knowledge", "review-sheets");
const COLUMNS = ["topic", "draft", "reviewer_decision", "corrected_text", "translation_bn", "translation_ar"];

export function buildSheets(size: number): Array<{ name: string; rows: Array<Record<string, string>> }> {
  const drafts = buildDrafts().sort(
    (a, b) => b.questions - a.questions || a.topic.localeCompare(b.topic),
  );
  const sheets: Array<{ name: string; rows: Array<Record<string, string>> }> = [];
  for (let i = 0; i < drafts.length; i += size) {
    const chunk = drafts.slice(i, i + size);
    sheets.push({
      name: `sheet-${String(sheets.length + 1).padStart(2, "0")}.csv`,
      rows: chunk.map((d) => ({
        topic: d.topic,
        draft: draftCell(d),
        reviewer_decision: "",
        corrected_text: "",
        translation_bn: "",
        translation_ar: "",
      })),
    });
  }
  return sheets;
}

const README = `# Review sheets — how to fill them in

Each sheet holds up to ${"200"} topics, most-asked first. One row per topic.

| column | what to do |
|---|---|
| \`topic\` | leave as is — it is the bank's topic name and the import key |
| \`draft\` | read it. Six fields: \`short\`, \`plain\`, \`interpreter_note\`, \`example\`, \`confusions\`, \`related\` |
| \`reviewer_decision\` | \`approve\` (use the draft as written), \`edit\` (use \`corrected_text\`), \`reject\` (not a term we should answer), or \`skip\` |
| \`corrected_text\` | required for \`edit\`. Write the answer the assistant should give, in plain English |
| \`translation_bn\` | optional Bengali, only if you are qualified to write it. Never machine-translated |
| \`translation_ar\` | optional Arabic, same rule |

**\`[NEEDS EXPERT]\`** means the repo had no source text for that field. Do not
leave a field as \`[NEEDS EXPERT]\` in an \`approve\` row: the import refuses it,
because a placeholder must never reach a patient.

A row with an empty \`reviewer_decision\` is ignored by the import — partial
sheets are safe to return.

Import a returned sheet:

    npm run review:import -- knowledge/review-sheets/returned/sheet-01.csv \\
      --reviewer="A. Rahman, medical interpreter" --date=2026-12-10

The importer writes approved entries into \`knowledge/terminology.md\`, refuses
answers that contain a placeholder, and prints what it changed.
`;

function main() {
  const sizeArg = process.argv.find((a) => a.startsWith("--size="));
  const size = sizeArg ? Number(sizeArg.split("=")[1]) : 200;
  const sheets = buildSheets(size);
  rmSync(DIR, { recursive: true, force: true });
  mkdirSync(DIR, { recursive: true });
  for (const sheet of sheets) {
    writeFileSync(path.join(DIR, sheet.name), toCsv(COLUMNS, sheet.rows));
    console.log(`${sheet.name}: ${sheet.rows.length} topics`);
  }
  writeFileSync(path.join(DIR, "README.md"), README);
  const total = sheets.reduce((s, x) => s + x.rows.length, 0);
  console.log(`\n${total} topics across ${sheets.length} sheets in ${path.relative(process.cwd(), DIR)}`);
  console.log(`rows still containing ${NEEDS_EXPERT}: ${sheets.reduce((s, x) => s + x.rows.filter((r) => r.draft!.includes(NEEDS_EXPERT)).length, 0)}`);
}

if (process.argv[1]?.endsWith("review-sheets.ts")) main();
