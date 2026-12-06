/**
 * Phase 4, task 2/7 — train the local intent classifier, evaluate it on the
 * held-out set, print a confusion matrix + the 10 most confused examples,
 * and save the model to src/server/assistant/nlu/model.json.
 *
 * Usage:  npm run train:nlu
 * Data:   data/training/intents-train.jsonl     (labeled, >=15 per intent)
 *         data/training/intents-heldout.jsonl   (held-out — never tuned on)
 * Output: src/server/assistant/nlu/model.json
 *         docs/agent-upgrade/05-phase4-nlu.txt  (matrix + confusion report)
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { trainClassifier, predict, type TrainExample } from "../src/server/assistant/nlu/classifier";
import { saveModel } from "../src/server/assistant/nlu/model";

type Row = { text: string; intent: string; src?: string };

function loadJsonl(p: string): Row[] {
  return readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Row);
}

function main() {
  const train: TrainExample[] = loadJsonl(
    path.join(process.cwd(), "data", "training", "intents-train.jsonl"),
  ).map((r) => ({ text: r.text, intent: r.intent }));
  const held: Row[] = loadJsonl(
    path.join(process.cwd(), "data", "training", "intents-heldout.jsonl"),
  );

  console.log(`train rows: ${train.length}  held-out rows: ${held.length}`);

  const model = trainClassifier(train);
  console.log(
    `features: ${model.features.length}  classes: ${model.classes.length}  epochs: ${model.train.epochs}`,
  );

  // ----- held-out evaluation -----
  const mistakes: Array<{ text: string; expected: string; got: string; prob: number }> = [];
  let correct = 0;

  for (const row of held) {
    const p = predict(model, row.text);
    const got = p.intent;
    if (got === row.intent) correct += 1;
    else {
      mistakes.push({ text: row.text, expected: row.intent, got, prob: p.confidence });
    }
  }
  const accuracy = correct / held.length;

  // ----- confusion matrix (rows = expected; per-row hits and misroutes) -----
  const lines: string[] = [];
  lines.push("PHASE 4 — NLU classifier accuracy (held-out set)");
  lines.push(`train=${train.length} held-out=${held.length} features=${model.features.length}`);
  lines.push(`accuracy: ${(accuracy * 100).toFixed(1)}%  (${correct}/${held.length})`);
  lines.push(`threshold: ${model.threshold}`);
  lines.push("");
  lines.push("Per-class held-out results (correct / total, with misroutes):");
  const byExpected = new Map<string, Map<string, number>>();
  for (const row of held) {
    const p = predict(model, row.text);
    if (!byExpected.has(row.intent)) byExpected.set(row.intent, new Map());
    const m = byExpected.get(row.intent)!;
    m.set(p.intent, (m.get(p.intent) ?? 0) + 1);
  }
  for (const exp of [...byExpected.keys()].sort()) {
    const m = byExpected.get(exp)!;
    const total = [...m.values()].reduce((a, b) => a + b, 0);
    const ok = m.get(exp) ?? 0;
    const wrong = [...m.entries()]
      .filter(([k]) => k !== exp)
      .map(([k, v]) => `${k}×${v}`)
      .join(", ");
    lines.push(`  ${exp.padEnd(22)} ${ok}/${total}${wrong ? `   misrouted: ${wrong}` : ""}`);
  }
  lines.push("");
  lines.push("10 most confused examples (highest-confidence mistakes first):");
  mistakes.sort((a, b) => b.prob - a.prob);
  mistakes.slice(0, 10).forEach((m, i) => {
    lines.push(`  ${String(i + 1).padStart(2)}. "${m.text}"  expected=${m.expected}  got=${m.got}  p=${m.prob.toFixed(2)}`);
  });

  saveModel(model);
  const reportPath = path.join(
    process.cwd(), "docs", "agent-upgrade", "05-phase4-nlu.txt",
  );
  mkdirSync(path.dirname(reportPath), { recursive: true });
  writeFileSync(reportPath, lines.join("\n") + "\n", "utf8");

  console.log(`accuracy: ${(accuracy * 100).toFixed(1)}% (${correct}/${held.length})`);
  for (const l of lines.slice(4)) console.log(l);
  console.log(`\nsaved model -> src/server/assistant/nlu/model.json`);
  console.log(`saved report -> docs/agent-upgrade/05-phase4-nlu.txt`);
}

main();
