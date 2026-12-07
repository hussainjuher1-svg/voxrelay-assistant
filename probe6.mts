import "dotenv/config";
import { retrieve } from "./src/server/assistant/knowledge/retriever";
for (const q of ["sight translaton","sight vs simultaneous","what is site translation","simultaneous vs consecutive","simultanoeus interpreting","consecutive interpreating"]) {
  const h = retrieve(q, null);
  console.log(q, "->", h.top?.entryId, "| repairedFrom:", (h as any).repairedFrom, "| overlap", h.overlap, "matched", h.matchedTerms, "/", h.contentTerms);
}
