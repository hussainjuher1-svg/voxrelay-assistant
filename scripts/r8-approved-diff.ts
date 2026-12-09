/** R8: per-row dump of the approved-topic slice, for before/after comparison. */
import "dotenv/config";
import { writeFileSync } from "node:fs";
import { getKnowledgeOrThrow } from "../src/server/assistant/knowledge/loader";
import { runBank } from "./question-bank";
import { parseCsv, coveringEntry } from "./topics-build";
import { readFileSync } from "node:fs";
import path from "node:path";

async function main() {
  const out = process.argv[2] ?? "/tmp/approved.csv";
  const rows = parseCsv(
    readFileSync("evals/question_bank/voxrelay_box_assistant_question_bank.csv", "utf8"),
  );
  const approved = getKnowledgeOrThrow().entries;
  const topicRows = parseCsv(readFileSync(path.join(process.cwd(), "knowledge", "topics.csv"), "utf8"));
  const approvedTopics = new Set(
    topicRows
      .filter((t) => t["exclude"] !== "true")
      .map((t) => t["topic"]!.trim())
      .filter((t) => coveringEntry(t, approved) !== null)
      .map((t) => t.toLowerCase()),
  );
  const slice = rows.filter((r) => approvedTopics.has(String(r.topic).trim().toLowerCase()));
  const results = await runBank(slice, (row) => {
    const entry = coveringEntry(String(row.topic ?? ""), approved);
    return entry ? entry.id : null;
  });
  const esc = (v: string) => `"${String(v).replace(/"/g, '""').replace(/\n/g, "\\n")}"`;
  const lines = ["id,topic,class,intent,question,reply"];
  for (const r of results) {
    lines.push([r.id, r.topic, r.class, r.intent, esc(r.question), esc(r.reply)].join(","));
  }
  writeFileSync(out, `${lines.join("\n")}\n`);
  const counts: Record<string, number> = {};
  for (const r of results) counts[r.class] = (counts[r.class] ?? 0) + 1;
  console.log(out, results.length, "rows", JSON.stringify(counts));
}
void main();
