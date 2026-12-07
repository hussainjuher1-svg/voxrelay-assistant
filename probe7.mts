import "dotenv/config";
import { repairQuery, searchCorpus } from "./src/server/assistant/knowledge/corpus";
import { retrieve } from "./src/server/assistant/knowledge/retriever";
const q="reserve an appointment";
console.log(JSON.stringify(repairQuery(q)));
console.log(JSON.stringify(retrieve(q,null).top));
console.log(searchCorpus(q).slice(0,3).map(h=>[h.entry.id,h.score.toFixed(3)]));
