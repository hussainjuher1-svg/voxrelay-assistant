/**
 * Re-index the knowledge base: force-reloads knowledge/*.md, validates the
 * format (throws on bad front matter / entries), and prints a summary.
 *
 * Run:  npx tsx scripts/reindex-knowledge.ts   (or: npm run knowledge:index)
 * The server also re-indexes automatically whenever files change on disk.
 */
import { resetKnowledgeCache, getKnowledgeOrThrow } from "../src/server/assistant/knowledge/loader";
import { resetSynonymCache } from "../src/server/assistant/knowledge/tokenize";
import { retrieve } from "../src/server/assistant/knowledge/retriever";

function main(): void {
  resetKnowledgeCache();
  resetSynonymCache();
  const data = getKnowledgeOrThrow();

  console.log(`knowledge re-indexed: ${data.files.length} files, ${data.entries.length} entries, ${data.rawVocab.size} raw terms`);
  console.log("");
  for (const e of data.entries) {
    console.log(`  ${e.id.padEnd(50)} dl=${String(e.dl).padStart(4)}  "${e.title}"`);
  }

  console.log("\nsmoke queries:");
  for (const q of ["what is interpretation", "how to book", "helicopter tours"]) {
    const hit = retrieve(q);
    console.log(
      `  "${q}" -> ${hit.tier} score=${hit.score} top=${hit.top?.entryId ?? "none"}`,
    );
  }
}

main();
