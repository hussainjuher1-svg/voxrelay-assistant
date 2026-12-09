/**
 * R3 — what the knowledge base is made of, and what is waiting for a human.
 *
 *   npm run knowledge:status           # counts + the drafts queue
 *   npm run knowledge:status -- --all  # every entry, one line each
 *
 * This is the terminal view of the same numbers /api/health reports, so a
 * deployment can be checked without a browser.
 */
import "dotenv/config";
import { getKnowledgeOrThrow, reviewStatus } from "../src/server/assistant/knowledge/loader";

function main() {
  const kb = getKnowledgeOrThrow();
  const review = reviewStatus();
  const boot = kb.all.filter((e) => (e.reviewer ?? "").startsWith("bootstrap:"));

  console.log(`entries parsed   : ${kb.all.length}`);
  console.log(`  approved       : ${kb.counts.approved}    (served to users)`);
  console.log(`  reviewed       : ${kb.counts.reviewed}    (signed off, not yet approved)`);
  console.log(`  draft          : ${kb.counts.draft}    (never served)`);
  console.log(`approved by bootstrap (pre-R3 content): ${review.approvedByBootstrap}`);
  console.log(`\n${review.message}`);

  if (review.approvedByBootstrap > 0) {
    console.log(
      "\nNOTE: those entries are the content that shipped before R3. They are approved\n" +
        "in the pipeline, but no expert has re-read them — the review sheets exist to\n" +
        "replace that marker with a name and a date.",
    );
  }

  if (process.argv.includes("--all")) {
    console.log("\nid | status | reviewer | reviewed_at | source_note");
    for (const e of kb.all) {
      console.log(
        `${e.id} | ${e.status} | ${e.reviewer ?? "-"} | ${e.reviewedAt ?? "-"} | ${(e.sourceNote ?? "-").slice(0, 60)}`,
      );
    }
    if (boot.length === 0) console.log("(no bootstrap entries)");
  }
}

main();
