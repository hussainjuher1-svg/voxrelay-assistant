import "dotenv/config";
import { corpusStats, searchCorpus, corpusAnswer, repairQuery, damerau } from "./src/server/assistant/knowledge/corpus";
console.log(corpusStats());
const qs = ["sight translaton","what is site translation","sight vs simultaneous","simultaneous vs consecutive","what is the cancellation policy","notice period","do i need to pay a deposit","how long before should i book","tubercolusis","diabeties"];
for (const q of qs) {
  const rep = repairQuery(q);
  const hits = searchCorpus(rep.query).slice(0,3);
  console.log(`\n> ${q}\n  repair: ${JSON.stringify(rep)}`);
  for (const h of hits) console.log(`   ${h.score.toFixed(3)} ${h.entry.level} ${h.entry.id} matched=${h.matched.join(",")} phrase=${h.phrase}`);
  const a = corpusAnswer(rep.query);
  console.log(`  answer: ${a ? a.span.slice(0,90)+" ["+a.entry.label+"]" : "null"}`);
}
